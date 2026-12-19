"use strict";
/*
 * Loja Delta TV (loja.deltatv.com.br): apps publicados pelo Superadmin.
 *  - icon / screenshots: nomes dos arquivos de imagem guardados na VPS (storage/store).
 *  - file_name / file_size / file_ext: pacote hospedado na VPS (apk, deb, exe...). NULL = usa external_url.
 *  - download_id: item espelhado em app_downloads (é assim que os painéis recebem o app, como já acontece com o APK Android).
 */
const UP = `
CREATE TABLE store_apps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug varchar(80) NOT NULL,
  name varchar(80) NOT NULL,
  platform varchar(20) NOT NULL,
  version varchar(40),
  summary varchar(160),
  description text,
  changelog text,
  requirements varchar(160),
  icon varchar(48),
  screenshots jsonb NOT NULL DEFAULT '[]'::jsonb,
  file_name varchar(48),
  file_size bigint,
  file_ext varchar(12),
  external_url text,
  downloader_code varchar(20),
  published boolean NOT NULL DEFAULT false,
  featured boolean NOT NULL DEFAULT false,
  show_in_panels boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  downloads integer NOT NULL DEFAULT 0,
  download_id uuid REFERENCES app_downloads(id) ON DELETE SET NULL,
  published_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_store_apps_platform CHECK (platform IN ('android','androidtv','firetv','linux','windows','macos','ios','tvos','roku','webos','tizen','web'))
);
CREATE UNIQUE INDEX ux_store_apps_slug ON store_apps (slug);
CREATE UNIQUE INDEX ux_store_apps_file_name ON store_apps (file_name) WHERE file_name IS NOT NULL;
CREATE INDEX ix_store_apps_published ON store_apps (published, featured, sort_order);
`;
const DOWN = `DROP TABLE IF EXISTS store_apps;`;
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(UP, { transaction }));
  },
  async down(queryInterface) {
    await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query(DOWN, { transaction }));
  },
};
