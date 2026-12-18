// Never consume configured API quotas or contact the deployment database in unit tests.
for (const key of [
  'DATABASE_URL', 'DB_BACKEND', 'DATACEDAR_API_KEY', 'INDIANAPI_API_KEY', 'TEJHQ_API_KEY',
  'EODHD_API_KEY', 'ALPHA_VANTAGE_API_KEY', 'BHARATSTOCK_API_KEY', 'MARKETLENS_ADMIN_PASSCODE',
]) delete process.env[key];
process.env.ENABLE_YAHOO_FINANCE = 'true';
process.env.V7_LIVE_ENTRY_DELIVERY_ENABLED = 'false';
