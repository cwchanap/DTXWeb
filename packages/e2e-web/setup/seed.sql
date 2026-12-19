-- packages/e2e-web/setup/seed.sql — idempotent five-chart seed for the parity gate.
-- TEST_USER_ID is substituted by prepare-stack.ts before execution.
DELETE FROM simfile_objects WHERE simfile_id IN (1001, 1002, 1003, 1004, 1005);
DELETE FROM dtx_files WHERE simfile_id IN (1001, 1002, 1003, 1004, 1005);
DELETE FROM simfiles WHERE id IN (1001, 1002, 1003, 1004, 1005);

INSERT INTO simfiles (id, title, artist, bpm, user_id, is_published, display_id, download_url)
VALUES (1001, 'E2E Lifecycle Chart', 'E2E', 120, '__TEST_USER_ID__', 0, 1001, NULL);

-- Published chart with both an R2 file and an external Drive URL.
INSERT INTO simfiles (id, title, artist, bpm, user_id, is_published, display_id, download_url)
VALUES (1002, 'E2E Download Chart', 'E2E', 140, '__TEST_USER_ID__', 1, 1002, 'https://drive.google.com/uc?export=download&id=e2e-both');

INSERT INTO simfiles (id, title, artist, bpm, user_id, is_published, display_id, download_url)
VALUES (1003, 'E2E Private Download Chart', 'E2E', 130, '__TEST_USER_ID__', 0, 1003, NULL);

-- Published chart with duplicate labels, a nested chart key and one declared
-- key that has no seeded R2 object. The Worker must serve the persisted exact
-- keys instead of matching uploaded objects at read time.
INSERT INTO simfiles (id, title, artist, bpm, user_id, is_published, display_id, download_url)
VALUES (1004, 'E2E SET.def Chart', 'E2E', 150, '__TEST_USER_ID__', 1, 1004, NULL);

-- Published chart with an external Drive URL only: no dtx_files, R2 objects or
-- inventory rows.
INSERT INTO simfiles (id, title, artist, bpm, user_id, is_published, display_id, download_url)
VALUES (1005, 'E2E Drive Only Chart', 'E2E', 160, '__TEST_USER_ID__', 1, 1005, 'https://drive.google.com/uc?export=download&id=e2e-drive-only');

INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('BASIC', 40, 1001, '1001/song.dtx');
INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('BASIC', 50, 1002, '1002/song.dtx');
INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('BASIC', 45, 1003, '1003/song.dtx');
INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('Basic Easy', 40, 1004, '1004/basic.dtx');
INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('Basic Multi', 60, 1004, '1004/maniac.dtx');
INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('Basic Multi', 50, 1004, '1004/extra.dtx');
INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('Extreme L6', 85, 1004, '1004/sub/lead.dtx');
INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('Missing Key', 55, 1004, '1004/missing.dtx');
