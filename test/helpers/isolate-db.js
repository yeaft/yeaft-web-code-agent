// Imported before the server modules in every isolated Vitest fork. Tests of
// persistence may still select their own on-disk fixture via vi.stubEnv.
delete process.env.SERVER_DATA_DIR;
delete process.env.COSMIC_WEB_DB_PATH;
delete process.env.TEST_DB_DIR;
process.env.TEST_DB_PATH = ':memory:';
