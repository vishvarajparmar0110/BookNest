-- ---------------------------------------------------------------
-- Book Notes database schema (with user accounts)
-- Run this in pgAdmin's Query Tool, connected to your book_notes
-- database (create it first: right-click Databases > Create > Database).
-- Safe to re-run: it drops and recreates the users and books tables.
-- ---------------------------------------------------------------

DROP TABLE IF EXISTS books;
DROP TABLE IF EXISTS users;

-- One row per registered person.
CREATE TABLE users (
  id            SERIAL PRIMARY KEY,
  email         VARCHAR(255) NOT NULL UNIQUE,   -- stored lowercase by the server
  password_hash TEXT NOT NULL,                  -- bcrypt hash, never the real password
  created_at    TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Every book belongs to exactly one user (one-to-many: users -> books).
CREATE TABLE books (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      VARCHAR(255) NOT NULL,
  author     VARCHAR(255) NOT NULL,
  isbn       VARCHAR(13),                 -- used to fetch the cover from Open Library
  rating     INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 10),
  date_read  DATE NOT NULL,
  summary    TEXT,                        -- short blurb shown on the list page
  notes      TEXT,                        -- your full notes shown on the book page
  cover_url  TEXT,                        -- filled in by the server via Axios
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Speed up "my books" lookups and the sort options on the home page
CREATE INDEX idx_books_user_id ON books (user_id);
CREATE INDEX idx_books_rating ON books (rating DESC);
CREATE INDEX idx_books_date_read ON books (date_read DESC);

-- Note: the login "session" table is created automatically by the server
-- the first time it starts, so you don't need to add it here.
