# Book Notes

A personal site for the books I've read: my ratings, the date I finished each one, and my notes so I remember the important parts. Inspired by Derek Sivers' [book page](https://sive.rs/book).

Built with **Node.js, Express, EJS, PostgreSQL (`pg`)** and **Axios**, with covers from the [Open Library Covers API](https://openlibrary.org/dev/docs/api/covers).

## Features

- **User accounts:** sign up and log in with an email and password. Every user has their own private library.
- Full CRUD: add, view, edit and delete books (stored in PostgreSQL)
- Sort the list by **recency**, **rating** or **title**
- Book covers fetched from Open Library using the book's ISBN
- Error handling for database failures, invalid form input and API failures (a missing cover simply falls back to a placeholder)

## Project structure

```
book-notes/
├── index.js            # Express server, auth, routes, DB + API logic
├── queries.sql         # Database schema (users + books)
├── package.json
├── .env.example        # Copy to .env and fill in your details
├── public/
│   ├── css/styles.css
│   └── js/main.js
└── views/
    ├── index.ejs       # Book list with sorting
    ├── book.ejs        # Single book with full notes
    ├── form.ejs        # Add / edit book form
    ├── login.ejs
    ├── register.ejs
    ├── 404.ejs
    └── partials/
        ├── header.ejs
        └── footer.ejs
```

## Setup

1. **Install dependencies**
   ```
   npm i
   ```

2. **Create the database** in pgAdmin: right-click *Databases* > *Create* > *Database*, name it `book_notes`.

3. **Create the tables**: open the Query Tool on `book_notes`, paste the contents of `queries.sql` and run it. (It drops and recreates `users` and `books`, so re-running it wipes your data.)

4. **Configure your environment**: copy `.env.example` to `.env` and fill in your PostgreSQL user and password. Set `SESSION_SECRET` to a long random string, for example:
   ```
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

5. **Start the server**
   ```
   node index.js
   ```
   or, with auto-restart on changes:
   ```
   nodemon index.js
   ```

6. Open <http://localhost:3000>, click **Sign up**, and add your first book.

## Database

Two tables, with a one-to-many relationship (one user has many books):

```
users 1 ───< books
```

**users**

| Column        | Type         | Notes                                   |
|---------------|--------------|-----------------------------------------|
| id            | SERIAL (PK)  |                                         |
| email         | VARCHAR(255) | unique, stored in lowercase             |
| password_hash | TEXT         | bcrypt hash, never the plain password   |
| created_at    | TIMESTAMP    | defaults to now                         |

**books**

| Column     | Type         | Notes                                         |
|------------|--------------|-----------------------------------------------|
| id         | SERIAL (PK)  |                                               |
| user_id    | INTEGER (FK) | references `users.id`, deleted with the user  |
| title      | VARCHAR(255) | required                                      |
| author     | VARCHAR(255) | required                                      |
| isbn       | VARCHAR(13)  | used to look up the cover                     |
| rating     | INTEGER      | 1-10                                          |
| date_read  | DATE         | required                                      |
| summary    | TEXT         | short blurb for the list page                 |
| notes      | TEXT         | full notes for the detail page                |
| cover_url  | TEXT         | set by the server after the API check         |
| created_at | TIMESTAMP    | defaults to now                               |

A third table, `session`, stores login sessions. The server creates it automatically on first start.

### draw.io diagram (for the planning requirement)

Draw two entity boxes, `users` and `books`, listing the columns above. Mark `id` as the primary key in each, mark `books.user_id` as a foreign key, and connect them with a one-to-many line (`users` 1 to many `books`).

## How login works

- Passwords are hashed with `bcryptjs` before being saved.
- After login, the server keeps a session (a signed cookie, with the session data stored in PostgreSQL).
- Every book route checks that you are logged in and only reads or changes rows where `user_id` matches you, so users cannot see or edit each other's books.

## How the Open Library API is used

When you add or edit a book, the server sends an Axios GET request to
`https://covers.openlibrary.org/b/isbn/{ISBN}-S.jpg?default=false`.
With `default=false` the API answers 404 when no cover exists, so the server stores the medium cover URL only when one is available.

## Routes

| Method | Path                | Purpose                                     |
|--------|---------------------|---------------------------------------------|
| GET    | `/register`         | Sign-up form                                |
| POST   | `/register`         | Create an account and log in                |
| GET    | `/login`            | Login form                                  |
| POST   | `/login`            | Log in                                      |
| POST   | `/logout`           | Log out                                     |
| GET    | `/`                 | List my books (`?sort=recency\|rating\|title`) |
| GET    | `/books/new`        | Add form                                    |
| POST   | `/books`            | Create a book                               |
| GET    | `/books/:id`        | View a book and its notes                   |
| GET    | `/books/:id/edit`   | Edit form                                   |
| POST   | `/books/:id/edit`   | Update a book                               |
| POST   | `/books/:id/delete` | Delete a book                               |
