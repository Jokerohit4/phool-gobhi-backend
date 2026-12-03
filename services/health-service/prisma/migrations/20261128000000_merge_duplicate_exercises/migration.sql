-- Merge reviewed public catalogue aliases into their canonical exercises.
-- Preserve the routine and session exercise rows and their existing workout sets.
BEGIN;

LOCK TABLE health."Exercise", health."ExerciseContent" IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  alias_pair record;
  canonical_id integer;
  duplicate_id integer;
BEGIN
  FOR alias_pair IN
    SELECT * FROM (VALUES
      ('Alternate Heel Touchers', 'Heel Touch'),
      ('Arnold Press', 'Arnold Dumbbell Press'),
      ('Barbell Row', 'Bent Over Barbell Row'),
      ('Barbell Squat', 'Barbell Full Squat'),
      ('Butterfly', 'Pec Deck Fly'),
      ('Cable Crunch', 'Kneeling Cable Crunch'),
      ('Cable Hammer Curls - Rope Attachment', 'Rope Hammer Curl'),
      ('Cable Woodchopper', 'Standing Cable Wood Chop'),
      ('Child''s Pose', 'Child Pose'),
      ('Close-Grip Bench Press', 'Close-Grip Barbell Bench Press'),
      ('Close-Grip Lat Pulldown', 'Close-Grip Front Lat Pulldown'),
      ('Crunches', 'Crunch'),
      ('Cycling', 'Outdoor Cycling'),
      ('Decline Dumbbell Press', 'Decline Dumbbell Bench Press'),
      ('Decline Smith Press', 'Smith Machine Decline Press'),
      ('Dumbbell Alternate Bicep Curl', 'Alternating Dumbbell Curl'),
      ('Dumbbell Calf Raise', 'Standing Dumbbell Calf Raise'),
      ('Dumbbell Flyes', 'Dumbbell Fly'),
      ('Dumbbell Front Raise', 'Front Two-Dumbbell Raise'),
      ('Dumbbell Incline Row', 'Incline Dumbbell Row'),
      ('Dumbbell Preacher Curl', 'Two-Arm Dumbbell Preacher Curl'),
      ('Dumbbell Rear Lunge', 'Dumbbell Reverse Lunge'),
      ('Dumbbell Reverse Wrist Curl', 'Seated Dumbbell Palms-Down Wrist Curl'),
      ('Dumbbell Shoulder Press', 'Seated Dumbbell Shoulder Press'),
      ('Dumbbell Skull Crusher', 'Lying Dumbbell Tricep Extension'),
      ('Dumbbell Step Ups', 'Dumbbell Step-up'),
      ('Dumbbell Upright Row', 'Standing Dumbbell Upright Row'),
      ('Dumbbell Wrist Curl', 'Palms-Up Dumbbell Wrist Curl Over A Bench'),
      ('Dips - Chest Version', 'Chest Dip'),
      ('External Rotation with Cable', 'Cable External Rotation'),
      ('Floor Press', 'Barbell Floor Press'),
      ('Front Cable Raise', 'Cable Front Raise'),
      ('Front Dumbbell Raise', 'Front Two-Dumbbell Raise'),
      ('Good Morning', 'Barbell Good Morning'),
      ('Incline Dumbbell Flyes', 'Incline Dumbbell Fly'),
      ('Incline Machine Chest Press', 'Leverage Incline Chest Press'),
      ('Kettlebell Snatch', 'One-Arm Kettlebell Snatch'),
      ('Lateral Raise', 'Side Lateral Raise'),
      ('Leg Extensions', 'Leg Extension'),
      ('Lying Leg Raise', 'Flat Bench Lying Leg Raise'),
      ('Open Palm Kettlebell Clean', 'One-Arm Open Palm Kettlebell Clean'),
      ('Pull Through', 'Cable Pull-Through'),
      ('Push-Up Wide', 'Wide Push-up'),
      ('Rack Pulls', 'Rack Pull'),
      ('Reverse Cable Curl', 'Cable Reverse Curl'),
      ('Reverse Dumbbell Curl', 'Standing Dumbbell Reverse Curl'),
      ('Reverse Grip Bent-Over Rows', 'Underhand Barbell Row'),
      ('Seated Dumbbell Press', 'Seated Dumbbell Shoulder Press'),
      ('Side Neck Stretch', 'Neck Side Stretch'),
      ('Side Plank', 'Forearm Side Plank'),
      ('Single-Arm Cable Curl', 'Standing One-Arm Cable Curl'),
      ('Single-Arm Dumbbell Press', 'Dumbbell One-Arm Shoulder Press'),
      ('Smith Machine Incline Press', 'Smith Machine Incline Bench Press'),
      ('Smith Machine Shoulder Press', 'Smith Machine Overhead Shoulder Press'),
      ('Split Squat with Dumbbells', 'Bulgarian Split Squat'),
      ('Step-Back Lunge', 'Reverse Lunge'),
      ('Triceps Kickback', 'Tricep Dumbbell Kickback'),
      ('Triceps Overhead Extension with Rope', 'Cable Rope Overhead Triceps Extension'),
      ('Triceps Pushdown - Rope Attachment', 'Rope Triceps Pushdown'),
      ('Two-Arm Kettlebell Jerk', 'Double Kettlebell Jerk'),
      ('Upright Barbell Row', 'Barbell Upright Row'),
      ('Upright Cable Row', 'Cable Upright Row')
    ) AS aliases(retired_name, canonical_name)
  LOOP
    SELECT "id" INTO canonical_id
    FROM health."Exercise"
    WHERE "createdByUserId" IS NULL
      AND lower("name") = lower(alias_pair.canonical_name)
    ORDER BY "id"
    LIMIT 1;

    FOR duplicate_id IN
      SELECT "id"
      FROM health."Exercise"
      WHERE "createdByUserId" IS NULL
        AND lower("name") = lower(alias_pair.retired_name)
      ORDER BY "id"
    LOOP
      IF canonical_id IS NULL THEN
        RAISE EXCEPTION 'Missing canonical exercise: %', alias_pair.canonical_name;
      END IF;

      UPDATE health."TemplateExercise" SET "exerciseId" = canonical_id
      WHERE "exerciseId" = duplicate_id;

      UPDATE health."SessionExercise" SET "exerciseId" = canonical_id
      WHERE "exerciseId" = duplicate_id;

      UPDATE health."Exercise" AS kept
      SET "difficulty" = COALESCE(kept."difficulty", retired."difficulty"),
          "demoImageUrl" = COALESCE(kept."demoImageUrl", retired."demoImageUrl"),
          "demoGifUrl" = COALESCE(kept."demoGifUrl", retired."demoGifUrl"),
          "mediaAttribution" = CASE
            WHEN kept."demoGifUrl" IS NULL AND retired."demoGifUrl" IS NOT NULL
              THEN retired."mediaAttribution"
            ELSE COALESCE(kept."mediaAttribution", retired."mediaAttribution")
          END
      FROM health."Exercise" AS retired
      WHERE kept."id" = canonical_id AND retired."id" = duplicate_id;

      -- Keep one copy of a video per exercise and language.
      DELETE FROM health."ExerciseFormVideo" AS retired
      USING health."ExerciseFormVideo" AS kept
      WHERE retired."exerciseId" = duplicate_id
        AND (kept."exerciseId" = canonical_id
          OR (kept."exerciseId" = duplicate_id AND kept."id" < retired."id"))
        AND retired."languageCode" = kept."languageCode"
        AND retired."youtubeVideoId" = kept."youtubeVideoId";

      UPDATE health."ExerciseFormVideo" SET "exerciseId" = canonical_id
      WHERE "exerciseId" = duplicate_id;

      -- Approved coaching copy takes precedence over an unapproved version.
      DELETE FROM health."ExerciseContent" AS kept
      USING health."ExerciseContent" AS retired
      WHERE kept."exerciseId" = canonical_id AND retired."exerciseId" = duplicate_id
        AND kept."lang" = retired."lang"
        AND kept."reviewStatus" <> 'approved' AND retired."reviewStatus" = 'approved';

      UPDATE health."ExerciseContent" AS retired SET "exerciseId" = canonical_id
      WHERE retired."exerciseId" = duplicate_id
        AND NOT EXISTS (
          SELECT 1 FROM health."ExerciseContent" AS kept
          WHERE kept."exerciseId" = canonical_id AND kept."lang" = retired."lang"
        );

      DELETE FROM health."ExerciseContent" WHERE "exerciseId" = duplicate_id;
      DELETE FROM health."Exercise" WHERE "id" = duplicate_id;
    END LOOP;
  END LOOP;
END $$;

COMMIT;
