const { Pool } = require('pg');
const { loadEnv, assertTestSafeDatabaseUrl } = require('../utils/env');
loadEnv();
// 테스트 실행 중 운영 DB 접속 차단 (로컬 호스트만 허용)
assertTestSafeDatabaseUrl();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});
module.exports = pool;
