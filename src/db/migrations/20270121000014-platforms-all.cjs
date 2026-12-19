"use strict";
/** Todas as plataformas aceitas: linux, windows, macos, ios, tvos, firetv (os apps saem um a um). Aditiva e repetível. */
const OLD = "'roku','android','tizen','webos','web','linux'";
const NEW = "'roku','android','tizen','webos','web','linux','windows','macos','ios','tvos','firetv'";
module.exports = {
  async up(q) {
    await q.sequelize.query(`
      ALTER TABLE devices DROP CONSTRAINT IF EXISTS ck_devices_platform;
      ALTER TABLE devices ADD CONSTRAINT ck_devices_platform CHECK (platform IN (${NEW}));
      ALTER TABLE licenses DROP CONSTRAINT IF EXISTS ck_licenses_platforms;
      ALTER TABLE licenses ADD CONSTRAINT ck_licenses_platforms CHECK (platforms <@ ARRAY[${NEW}]::text[] AND cardinality(platforms) > 0);
      ALTER TABLE licenses ALTER COLUMN platforms SET DEFAULT ARRAY[${NEW}]::text[];
      UPDATE licenses SET platforms = ARRAY[${NEW}]::text[] WHERE platforms @> ARRAY['roku','android','tizen','webos','web']::text[];
    `);
  },
  async down(q) {
    await q.sequelize.query(`
      UPDATE devices SET platform='android', app_id='delta-tv-android', device_key='android:' || mac WHERE platform IN ('windows','macos','ios','tvos','firetv') AND mac IS NOT NULL;
      UPDATE licenses SET platforms = ARRAY(SELECT x FROM unnest(platforms) x WHERE x IN (${OLD}));
      ALTER TABLE devices DROP CONSTRAINT IF EXISTS ck_devices_platform;
      ALTER TABLE devices ADD CONSTRAINT ck_devices_platform CHECK (platform IN (${OLD}));
      ALTER TABLE licenses DROP CONSTRAINT IF EXISTS ck_licenses_platforms;
      ALTER TABLE licenses ADD CONSTRAINT ck_licenses_platforms CHECK (platforms <@ ARRAY[${OLD}]::text[] AND cardinality(platforms) > 0);
      ALTER TABLE licenses ALTER COLUMN platforms SET DEFAULT ARRAY[${OLD}]::text[];
    `);
  },
};
