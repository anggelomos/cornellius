-- Decision 66: eight guiding questions instead of nine (depth, the old Q3, is inferred from Q1).
-- States saved under the nine-question numbering (no questionSet) get lastQuestion in the new numbering,
-- keep the original as legacyLastQuestion, and are marked questionSet 2. Additive and idempotent:
-- rows already marked are skipped, and nothing else in the state changes.
UPDATE "cornellius"."notebooks"
SET "onboarding" = "onboarding" || jsonb_build_object(
  'questionSet', 2,
  'legacyLastQuestion', "onboarding"->'lastQuestion',
  'lastQuestion', CASE "onboarding"->>'lastQuestion'
    WHEN '1' THEN 1 WHEN '2' THEN 2 WHEN '3' THEN 2 WHEN '4' THEN 3 WHEN '5' THEN 4
    WHEN '6' THEN 5 WHEN '7' THEN 6 WHEN '8' THEN 7 WHEN '9' THEN 8
  END
)
WHERE "onboarding" IS NOT NULL AND NOT ("onboarding" ? 'questionSet');
