CREATE TABLE review_recoveries (
  review_id TEXT PRIMARY KEY REFERENCES reviews(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK(attempt>0),
  next_at INTEGER NOT NULL
);
CREATE INDEX review_recoveries_due ON review_recoveries(next_at,review_id);
