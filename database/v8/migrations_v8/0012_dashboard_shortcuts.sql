-- MetaZone V8 Part 21: retired. This number used to hold the Admin-configured Dashboard shortcuts (app_config row 'dashboard_shortcuts',
-- get_my_dashboard_shortcuts, admin_set_dashboard_shortcuts). Dashboard shortcuts are now chosen by each user inside the app (D18), so a
-- database that starts from zero no longer creates any of it. The file is kept as an empty step so the numbering stays 0001..NNNN without gaps.
-- A live database that already has those objects loses them in 0040 (the stored app_config row is kept, nothing is deleted).
select 1;
