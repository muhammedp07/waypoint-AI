-- Least-privilege runtime role: DML only, no DDL. The `nav` owner role is used only for schema init.
CREATE ROLE nav_app LOGIN PASSWORD 'nav_app_dev_pw';
GRANT CONNECT ON DATABASE nav TO nav_app;
GRANT USAGE ON SCHEMA public TO nav_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO nav_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO nav_app;
