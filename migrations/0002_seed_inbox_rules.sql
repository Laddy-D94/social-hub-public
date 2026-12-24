-- Placeholder job-lane exclusions. Job Hunter + Hands freeze the real label list later.
-- Job mail must not surface as lane=social. Signal is not a spoke.

INSERT OR IGNORE INTO si_inbox_rules (
  id, spoke, name, enabled, priority, match_json, action, lane, created_at, updated_at
) VALUES (
  '01PLACEHOLDERJOBUSAJOBS000001',
  'gmail',
  'placeholder-job-usajobs',
  1,
  10,
  '{"labels":["JOB","JOBS","USAJOBS"],"from_hosts":["usajobs.gov","indeedemail.com","indeed.com"],"subject_contains":["USAJOBS","job alert","application received","your application"]}',
  'lane',
  'job',
  1757000000000,
  1757000000000
);

INSERT OR IGNORE INTO si_inbox_rules (
  id, spoke, name, enabled, priority, match_json, action, lane, created_at, updated_at
) VALUES (
  '01PLACEHOLDERJOBHUNTERDROP001',
  'gmail',
  'placeholder-job-hunter-drop',
  1,
  20,
  '{"from_hosts":["usajobs.gov"],"keywords":["vacancy announcement","delegated examining"]}',
  'drop',
  NULL,
  1757000000000,
  1757000000000
);
