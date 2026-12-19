"use strict";
/** Nova plataforma "linux" (app desktop Ubuntu): amplia as listas permitidas em devices.platform e licenses.platforms. Aditiva. */
const OLD = "'roku','android','tizen','webos','web'";
const NEW = "'roku','android','tizen','webos','web','linux'";
module.exports = {
  async up(q) {
    await q.sequelize.query(`
      ALTER TABLE devices DROP CONSTRAINT IF EXISTS ck_devices_platform;
      ALTER TABLE devices ADD CONSTRAINT ck_devices_platform CHECK (platform IN (${NEW}));
      ALTER TABLE licenses DROP CONSTRAINT IF EXISTS ck_licenses_platforms;
      ALTER TABLE licenses ADD CONSTRAINT ck_licenses_platforms CHECK (platforms <@ ARRAY[${NEW}]::text[] AND cardinality(platforms) > 0);
      ALTER TABLE licenses ALTER COLUMN platforms SET DEFAULT ARRAY[${NEW}]::text[];
      UPDATE licenses SET platforms = array_append(platforms, 'linux') WHERE NOT ('linux' = ANY(platforms)) AND platforms @> ARRAY['roku','android','tizen','webos','web']::text[];
    `);
  },
  async down(q) {
    await q.sequelize.query(`
      UPDATE devices SET platform='android', app_id='delta-tv-android', device_key='android:' || mac WHERE platform='linux' AND mac IS NOT NULL;
      UPDATE licenses SET platforms = array_remove(platforms, 'linux');
      ALTER TABLE devices DROP CONSTRAINT IF EXISTS ck_devices_platform;
      ALTER TABLE devices ADD CONSTRAINT ck_devices_platform CHECK (platform IN (${OLD}));
      ALTER TABLE licenses DROP CONSTRAINT IF EXISTS ck_licenses_platforms;
      ALTER TABLE licenses ADD CONSTRAINT ck_licenses_platforms CHECK (platforms <@ ARRAY[${OLD}]::text[] AND cardinality(platforms) > 0);
      ALTER TABLE licenses ALTER COLUMN platforms SET DEFAULT ARRAY[${OLD}]::text[];
    `);
  },
};
