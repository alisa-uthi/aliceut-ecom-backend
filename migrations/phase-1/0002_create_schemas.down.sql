-- No CASCADE: a schema that still holds objects must fail the revert, not be silently emptied.
DROP SCHEMA IF EXISTS platform;
DROP SCHEMA IF EXISTS notifications;
DROP SCHEMA IF EXISTS admin;
DROP SCHEMA IF EXISTS seller;
DROP SCHEMA IF EXISTS orders;
DROP SCHEMA IF EXISTS cart;
DROP SCHEMA IF EXISTS inventory;
DROP SCHEMA IF EXISTS pricing;
DROP SCHEMA IF EXISTS catalog;
DROP SCHEMA IF EXISTS identity;
