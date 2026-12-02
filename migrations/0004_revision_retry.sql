CREATE INDEX reviews_revision_retry_due
  ON reviews(json_extract(feedback,'$.revisionRetry.nextAt'),created_at)
  WHERE status='completed'
    AND CASE WHEN json_valid(feedback) THEN json_type(feedback,'$.revisionRetry.nextAt')='integer' ELSE 0 END;
