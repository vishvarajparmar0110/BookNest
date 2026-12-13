// ---------------------------------------------------------------
// Book Notes - Express server
// - Users register / log in with email + password (bcrypt hashed)
//   or with Google (OAuth 2.0 via Passport)
// - Each user only sees and edits their OWN books
// - Books + notes live in PostgreSQL
// - Covers come from the Open Library Covers API via Axios
// ---------------------------------------------------------------
import express from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import bcrypt from "bcryptjs";
import axios from "axios";
import passport from "passport";
import GoogleStrategy from "passport-google-oauth2";
import pg from "pg";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = process.env.PORT || 3000;

// ---------- Database ----------
// Return DATE columns as plain "YYYY-MM-DD" strings instead of JS Date
// objects, which avoids timezone shifting when we display them.
pg.types.setTypeParser(1082, (value) => value);

const db = new pg.Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: process.env.DB_PORT,
});

db.on("error", (err) => {
  console.error("Unexpected database error:", err.message);
});

// ---------- Middleware ----------
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.use(express.static(path.join(__dirname, "public")));
app.use(express.urlencoded({ extended: true }));

// Sessions are stored in PostgreSQL (table "session", created automatically)
// so users stay logged in even if the server restarts.
const PgStore = connectPgSimple(session);

if (!process.env.SESSION_SECRET) {
  console.warn("WARNING: SESSION_SECRET is not set in .env. Using an insecure default.");
}

app.use(
  session({
    store: new PgStore({ pool: db, createTableIfMissing: true }),
    secret: process.env.SESSION_SECRET || "dev-only-insecure-secret",
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,           // JS in the browser cannot read the cookie
      sameSite: "lax",          // basic protection against cross-site form posts
      maxAge: 1000 * 60 * 60 * 24 * 7, // stay logged in for 7 days
    },
  })
);

// Passport is only used to talk to Google. We keep our own
// req.session.user, so no passport.session() / serialize is needed.
app.use(passport.initialize());

// Make the logged-in user available to every EJS view as "user".
app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  next();
});

/** Route guard: only logged-in users may continue. */
function requireLogin(req, res, next) {
  if (!req.session.user) return res.redirect("/login");
  next();
}

/** Route guard: logged-in users have no reason to see login/register. */
function redirectIfLoggedIn(req, res, next) {
  if (req.session.user) return res.redirect("/");
  next();
}

// ---------- Helpers ----------

// Whitelist of allowed sort options. We NEVER put user input directly
// into SQL; the user only picks a key and we map it to a safe clause.
const SORT_OPTIONS = {
  recency: "date_read DESC, id DESC",
  rating: "rating DESC, date_read DESC",
  title: "LOWER(title) ASC",
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Ask the Open Library Covers API whether a cover exists for an ISBN.
 * Adding ?default=false makes the API return 404 instead of a blank
 * placeholder image, so we can tell if a cover really exists.
 * Returns the medium cover URL, or null if none / on error.
 */
async function fetchCoverUrl(isbn) {
  if (!isbn) return null;
  const cleanIsbn = isbn.replace(/[^0-9Xx]/g, "");
  if (!cleanIsbn) return null;

  const checkUrl = `https://covers.openlibrary.org/b/isbn/${cleanIsbn}-S.jpg?default=false`;
  try {
    await axios.get(checkUrl, { responseType: "arraybuffer", timeout: 6000 });
    return `https://covers.openlibrary.org/b/isbn/${cleanIsbn}-M.jpg`;
  } catch (err) {
    if (err.response && err.response.status === 404) {
      console.log(`No Open Library cover found for ISBN ${cleanIsbn}`);
    } else {
      console.error("Open Library API error:", err.message);
    }
    return null;
  }
}

/** Pull and tidy the form fields so add and edit share the same logic. */
function parseBookForm(body) {
  return {
    title: (body.title || "").trim(),
    author: (body.author || "").trim(),
    isbn: (body.isbn || "").replace(/[^0-9Xx]/g, ""),
    rating: parseInt(body.rating, 10),
    date_read: body.date_read,
    summary: (body.summary || "").trim(),
    notes: (body.notes || "").trim(),
  };
}

/** Returns an error message string if the form is invalid, else null. */
function validateBook(book) {
  if (!book.title) return "Title is required.";
  if (!book.author) return "Author is required.";
  if (!Number.isInteger(book.rating) || book.rating < 1 || book.rating > 10) {
    return "Rating must be a whole number between 1 and 10.";
  }
  if (!book.date_read) return "Please choose the date you finished reading.";
  return null;
}

/** Log a user in: create a fresh session (prevents session fixation). */
function startSession(req, userRow, done) {
  req.session.regenerate((err) => {
    if (err) return done(err);
    req.session.user = { id: userRow.id, email: userRow.email };
    req.session.save(done);
  });
}

// ---------- Google OAuth strategy ----------
// NOTE: users.password_hash must allow NULL (Google users have no password):
//   ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
passport.use(
  "google",
  new GoogleStrategy(
    {
      clientID: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      // Must match EXACTLY what is listed under "Authorized redirect URIs"
      // in the Google Cloud Console.
      callbackURL:
        process.env.GOOGLE_CALLBACK_URL ||
        "http://localhost:3000/auth/google/callback",
      userProfileURL: "https://www.googleapis.com/oauth2/v3/userinfo",
    },
    async (accessToken, refreshToken, profile, cb) => {
      try {
        const email = (profile.email || "").trim().toLowerCase();
        if (!email) return cb(new Error("Your Google account has no email address."));

        // Existing user (registered with password or Google before)?
        const found = await db.query(
          "SELECT id, email FROM users WHERE email = $1",
          [email]
        );
        if (found.rows.length > 0) return cb(null, found.rows[0]);

        // First time with Google: create the account without a password.
        const created = await db.query(
          "INSERT INTO users (email, password_hash) VALUES ($1, NULL) RETURNING id, email",
          [email]
        );
        return cb(null, created.rows[0]);
      } catch (err) {
        return cb(err);
      }
    }
  )
);

// ---------- Auth routes ----------

// Register (form)
app.get("/register", redirectIfLoggedIn, (req, res) => {
  res.render("register", { error: null, email: "" });
});

// Register (submit)
app.post("/register", redirectIfLoggedIn, async (req, res) => {
  const email = (req.body.email || "").trim().toLowerCase();
  const password = req.body.password || "";
  const confirm = req.body.confirm_password || "";

  // Validate input before touching the database.
  let error = null;
  if (!EMAIL_PATTERN.test(email)) error = "Please enter a valid email address.";
  else if (password.length < 8) error = "Password must be at least 8 characters.";
  else if (password !== confirm) error = "Passwords do not match.";
  if (error) return res.status(400).render("register", { error, email });

  try {
    // Never store the plain password, only a salted bcrypt hash.
    const hash = await bcrypt.hash(password, 10);
    const result = await db.query(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email",
      [email, hash]
    );
    startSession(req, result.rows[0], (err) => {
      if (err) {
        console.error("Session error after register:", err.message);
        return res.redirect("/login");
      }
      res.redirect("/");
    });
  } catch (err) {
    // 23505 = unique_violation: that email is already registered.
    if (err.code === "23505") {
      return res.status(400).render("register", {
        error: "An account with that email already exists. Try logging in.",
        email,
      });
    }
    console.error("Error registering user:", err.message);
    res.status(500).render("register", {
      error: "Could not create your account. Please try again.",
      email,
    });
  }
});

// Login (form)
app.get("/login", redirectIfLoggedIn, (req, res) => {
  res.render("login", { error: null, email: "" });
});

// Login (submit)
app.post("/login", redirectIfLoggedIn, async (req, res) => {
  const email = (req.body.email || "").trim().toLowerCase();
  const password = req.body.password || "";
  // One generic message so we don't reveal which emails are registered.
  const badLogin = "Incorrect email or password.";

  if (!email || !password) {
    return res.status(400).render("login", { error: badLogin, email });
  }

  try {
    const result = await db.query(
      "SELECT id, email, password_hash FROM users WHERE email = $1",
      [email]
    );
    const found = result.rows[0];
    // Google-only accounts have no password_hash, so they can't use this form.
    const ok =
      found &&
      found.password_hash &&
      (await bcrypt.compare(password, found.password_hash));
    if (!ok) return res.status(401).render("login", { error: badLogin, email });

    startSession(req, found, (err) => {
      if (err) {
        console.error("Session error after login:", err.message);
        return res.status(500).render("login", {
          error: "Could not log you in. Please try again.",
          email,
        });
      }
      res.redirect("/");
    });
  } catch (err) {
    console.error("Error logging in:", err.message);
    res.status(500).render("login", {
      error: "Something went wrong. Please try again.",
      email,
    });
  }
});

// Google: step 1 - send the user to Google's consent screen
app.get(
  "/auth/google",
  redirectIfLoggedIn,
  passport.authenticate("google", {
    scope: ["profile", "email"],
    session: false,
  })
);

// Google: step 2 - Google sends the user back here
app.get("/auth/google/callback", (req, res, next) => {
  passport.authenticate("google", { session: false }, (err, user, info) => {
    if (err) {
      console.error("Google auth error:", err);
      return res.redirect("/login");
    }
    if (!user) {
      console.error("Google auth failed:", info);
      return res.redirect("/login");
    }
    startSession(req, user, (sessionErr) => {
      if (sessionErr) {
        console.error("Session error after Google login:", sessionErr.message);
        return res.redirect("/login");
      }
      res.redirect("/");
    });
  })(req, res, next);
});

// Logout (POST so another website can't log you out with a simple link)
app.post("/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("connect.sid");
    res.redirect("/login");
  });
});

// ---------- Book routes (all require login; all scoped to the user) ----------

// READ: list this user's books, with sorting (?sort=recency|rating|title)
app.get("/", requireLogin, async (req, res) => {
  const sortKey = SORT_OPTIONS[req.query.sort] ? req.query.sort : "recency";
  try {
    const result = await db.query(
      `SELECT id, title, author, rating, date_read, summary, cover_url
       FROM books WHERE user_id = $1 ORDER BY ${SORT_OPTIONS[sortKey]}`,
      [req.session.user.id]
    );
    res.render("index", { books: result.rows, sort: sortKey, error: null });
  } catch (err) {
    console.error("Error loading books:", err.message);
    res.status(500).render("index", {
      books: [],
      sort: sortKey,
      error: "Could not load books. Is PostgreSQL running and configured?",
    });
  }
});

// CREATE (form)
app.get("/books/new", requireLogin, (req, res) => {
  res.render("form", { book: {}, action: "/books", heading: "Add a book", error: null });
});

// CREATE (submit)
app.post("/books", requireLogin, async (req, res) => {
  const book = parseBookForm(req.body);
  const error = validateBook(book);
  if (error) {
    return res.status(400).render("form", {
      book, action: "/books", heading: "Add a book", error,
    });
  }

  try {
    const cover_url = await fetchCoverUrl(book.isbn);
    await db.query(
      `INSERT INTO books (user_id, title, author, isbn, rating, date_read, summary, notes, cover_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [req.session.user.id, book.title, book.author, book.isbn || null, book.rating,
       book.date_read, book.summary, book.notes, cover_url]
    );
    res.redirect("/");
  } catch (err) {
    console.error("Error adding book:", err.message);
    res.status(500).render("form", {
      book, action: "/books", heading: "Add a book",
      error: "Something went wrong saving your book. Please try again.",
    });
  }
});

// READ: single book with full notes (only if it belongs to this user)
app.get("/books/:id", requireLogin, async (req, res) => {
  try {
    const result = await db.query(
      "SELECT * FROM books WHERE id = $1 AND user_id = $2",
      [req.params.id, req.session.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).render("404", { message: "That book doesn't exist." });
    }
    res.render("book", { book: result.rows[0] });
  } catch (err) {
    console.error("Error loading book:", err.message);
    res.status(500).render("404", { message: "Could not load that book." });
  }
});

// UPDATE (form)
app.get("/books/:id/edit", requireLogin, async (req, res) => {
  try {
    const result = await db.query(
      "SELECT * FROM books WHERE id = $1 AND user_id = $2",
      [req.params.id, req.session.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).render("404", { message: "That book doesn't exist." });
    }
    res.render("form", {
      book: result.rows[0],
      action: `/books/${req.params.id}/edit`,
      heading: "Edit book",
      error: null,
    });
  } catch (err) {
    console.error("Error loading edit form:", err.message);
    res.status(500).render("404", { message: "Could not load that book." });
  }
});

// UPDATE (submit)
app.post("/books/:id/edit", requireLogin, async (req, res) => {
  const id = req.params.id;
  const book = { ...parseBookForm(req.body), id };
  const error = validateBook(book);
  if (error) {
    return res.status(400).render("form", {
      book, action: `/books/${id}/edit`, heading: "Edit book", error,
    });
  }

  try {
    // Re-check the cover in case the ISBN changed.
    const cover_url = await fetchCoverUrl(book.isbn);
    const result = await db.query(
      `UPDATE books
       SET title=$1, author=$2, isbn=$3, rating=$4, date_read=$5,
           summary=$6, notes=$7, cover_url=$8
       WHERE id=$9 AND user_id=$10`,
      [book.title, book.author, book.isbn || null, book.rating,
       book.date_read, book.summary, book.notes, cover_url, id, req.session.user.id]
    );
    if (result.rowCount === 0) {
      return res.status(404).render("404", { message: "That book doesn't exist." });
    }
    res.redirect(`/books/${id}`);
  } catch (err) {
    console.error("Error updating book:", err.message);
    res.status(500).render("form", {
      book, action: `/books/${id}/edit`, heading: "Edit book",
      error: "Something went wrong updating your book. Please try again.",
    });
  }
});

// DELETE (only this user's own book)
app.post("/books/:id/delete", requireLogin, async (req, res) => {
  try {
    await db.query("DELETE FROM books WHERE id = $1 AND user_id = $2", [
      req.params.id,
      req.session.user.id,
    ]);
    res.redirect("/");
  } catch (err) {
    console.error("Error deleting book:", err.message);
    res.status(500).render("404", { message: "Could not delete that book." });
  }
});

// Catch-all for unknown URLs
app.use((req, res) => {
  res.status(404).render("404", { message: "Page not found." });
});

app.listen(port, () => {
  console.log(`Book Notes running at http://localhost:${port}`);
});