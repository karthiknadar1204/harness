ALTER TABLE learning_jobs ADD COLUMN assessment TEXT
  CHECK(assessment IS NULL OR (json_valid(assessment) AND length(assessment)<=2048));
