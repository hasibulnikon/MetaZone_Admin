# SQL run order (V8)

> **Storage is not touched by SQL.** A database reset also needs the `addon-tools` bucket emptied in the Supabase Dashboard, otherwise re-uploading a tool version fails as a duplicate.
>
> Working SQL: `MetaZone_App/supabase/migrations/` and `MetaZone_Admin/database/` (identical copies). `_archive_pre_v8/` is history only, never run it.

Pick ONE path.

**A. Live database (the old chain is already applied):** run `V8_00_REMOVE_OLD.sql` once. It removes the old add-on system, Upcoming Features and API Provider Announcements and prints one result row (`old_tables_left`, `old_functions_left`, `addon_page_rows_left` must be 0). If it prints a NOTICE about the bucket `addons`, empty and delete that bucket in Dashboard -> Storage. Then run the four small additive files after it, in this order: `0038_addon_tools_delete_tool.sql`, `0039_addon_tools_page_and_labels.sql`, `0040_global_switch_order_shortcuts.sql`, `0041_addon_tools_publish_update.sql` (each re-runnable). Then `0042_unified_search_keyword_tags.sql`, `0043_unified_search_keyword_query.sql`, `0044_unified_search_approve_all.sql` and `0045_addon_tools_deleted_ids.sql` (v1.0.2, re-runnable).

**B. New / reset database:** run the files below in order, once each.

| Done | No. | File | What it does |
|---|---|---|---|
| [ ] | 0001 | `0001_metazone_accounts.sql` | Accounts: profiles, subscriptions, usage, admin_users, app_config, reservations, core RPCs. |
| [ ] | 0002 | `0002_premium_info.sql` | Premium payment info settings and functions. |
| [ ] | 0003 | `0003_plan_limits.sql` | Free / Premium plan limits and their admin functions. |
| [ ] | 0004 | `0004_abuse_limits.sql` | Abuse limits (rate limits per user). |
| [ ] | 0005 | `0005_version_control.sql` | App version control (app_versions, active / latest / yanked). |
| [ ] | 0006 | `0006_page_access.sql` | Page access: page_flags, user_page_overrides, get_my_pages, page checks in reserve_generations. |
| [ ] | 0007 | `0007_tracker_page_kind.sql` | Tracker joins the page-checked generation kinds (reserve_generations). |
| [ ] | 0008 | `0008_admin_users_versions_ai_tracker.sql` | Admin users / versions / AI access, nickname, delete user; Tracker search table (retired again in 0014). |
| [ ] | 0009 | `0009_plan_page_access.sql` | Per-plan page access (enabled_free / enabled_premium) and the Admin functions for it. |
| [ ] | 0010 | `0010_page_kind_and_admin_guard.sql` | page_flags.kind (only 'page') and the admin check mz_addon_admin() used by Storage policies. |
| [ ] | 0011 | `0011_page_control_and_audit.sql` | Page control: control_audit, protected pages (Home / Settings), _page_enabled, admin_set_page_*, admin_list_pages, admin_get_user_pages. |
| [ ] | 0012 | `0012_dashboard_shortcuts.sql` | Empty placeholder (Part 21): Dashboard shortcuts are chosen by each user in the app, nothing is created. |
| [ ] | 0013 | `0013_page_registry_and_nav.sql` | Page registry and left-navigation switch (nav_visible, admin_register_page, placement functions). |
| [ ] | 0014 | `0014_retire_tracker_database_objects.sql` | Removes the old Tracker search objects; admin_list_users without tracker columns. |
| [ ] | 0015 | `0015_restore_tracker_page.sql` | Adds the built-in 'tracker' page row (Everyone ON, Free OFF, Premium ON). |
| [ ] | 0016 | `0016_ai_provider_catalog.sql` | AI provider catalog: ai_providers, models, packages, 'ai-providers' bucket + policies. |
| [ ] | 0017 | `0017_ai_provider_force_update.sql` | AI provider force update and package metadata. |
| [ ] | 0018 | `0018_restore_default_ai_providers.sql` | admin_restore_default_ai_catalog() (Restore defaults button). |
| [ ] | 0019 | `0019_removed_providers_models_archive.sql` | Removed providers / models archive and their admin functions. |
| [ ] | 0020 | `0020_openai_compatible_providers.sql` | OpenAI-compatible providers (ai_provider_openai_config). |
| [ ] | 0021 | `0021_bulk_import_ai_models.sql` | Bulk model import: admin_import_ai_models(). |
| [ ] | 0022 | `0022_addon_tools.sql` | Addon Tools foundation: catalog, releases, user access, audit, 'addon-tools' bucket + policies. |
| [ ] | 0023 | `0023_addon_tools_catalog_metadata.sql` | Addon Tools catalog metadata (category, tags, icon, plan availability). |
| [ ] | 0024 | `0024_addon_tools_admin_list_metadata.sql` | admin_addon_tools_list() with metadata. |
| [ ] | 0025 | `0025_addon_tools_developer_import_permission.sql` | Addon Tools Developer Import permission. |
| [ ] | 0026 | `0026_addon_tools_developer_options_access.sql` | Addon Tools Developer Options access controls. |
| [ ] | 0027 | `0027_addon_tools_developer_access_requests.sql` | Addon Tools Developer Options access requests (user side). |
| [ ] | 0028 | `0028_addon_tools_developer_request_admin.sql` | Addon Tools Developer request handling (Admin side). |
| [ ] | 0029 | `0029_unified_search_foundation.sql` | Unified Search foundation tables. |
| [ ] | 0030 | `0030_unified_search_ingest.sql` | Unified Search ingest functions. |
| [ ] | 0031 | `0031_unified_search_merge.sql` | Unified Search merge. |
| [ ] | 0032 | `0032_unified_search_datasets.sql` | Unified Search datasets. |
| [ ] | 0033 | `0033_unified_search_dataset_ops.sql` | Unified Search dataset operations. |
| [ ] | 0034 | `0034_unified_search_access.sql` | Unified Search access (plan / user). |
| [ ] | 0035 | `0035_unified_search_read.sql` | Unified Search read functions. |
| [ ] | 0036 | `0036_unified_search_contributor_admin.sql` | Unified Search contributor admin. |
| [ ] | 0037 | `0037_addon_tools_files_write_permission.sql` | Addon Tools files-write permission. |
| [ ] | 0038 | `0038_addon_tools_delete_tool.sql` | Addon Tools: delete a tool (function + guard exception). Also run it on a live database after `V8_00_REMOVE_OLD.sql`. |
| [ ] | 0039 | `0039_addon_tools_page_and_labels.sql` | Add-on page row (Everyone ON, Free OFF, Premium ON) + page names (Generate (Metadata), Generate (Prompt), Prompt Tool, Batch Generation, Adobe Tracker). Also run it on a live database after `V8_00_REMOVE_OLD.sql`. |
| [ ] | 0040 | `0040_global_switch_order_shortcuts.sql` | Global Switch: `global_off` flag in `admin_list_pages` / `admin_get_user_pages`; page order Generate (Metadata), Generate (Prompt), Embed, ...; removes the Admin Dashboard-shortcut functions (stored data kept). Also run it on a live database after 0039. |
| [ ] | 0041 | `0041_addon_tools_publish_update.sql` | Addon Tools: "Update tool" in one transaction (make the new release current + optional forced-update floor; refuses a lower version). Also run it on a live database after 0040. |
| [ ] | 0042 | `0042_unified_search_keyword_tags.sql` | v1.0.2: searched keywords of library assets + `admin_unified_keyword_tag()`. Run it before using keyword import in the Admin. |
| [ ] | 0043 | `0043_unified_search_keyword_query.sql` | v1.0.2: `unified_library_query` filters by searched keyword and returns `searched_keywords` per asset. |
| [ ] | 0044 | `0044_unified_search_approve_all.sql` | v1.0.2 Part 6A: `admin_unified_dataset_approve_all()` approves every candidate dataset (oldest first, each one replaces the contributor's active data, one failure does not stop the rest). Needed by the Admin "Approve all" button (Part 6B). |
| [ ] | 0045 | `0045_addon_tools_deleted_ids.sql` | v1.0.2 Part 8: `addon_tools_deleted_ids()` tells the app which installed tools were DELETED from the catalog (vs. only access removed), so it can remove them from the PC automatically. Without it nothing is auto-removed (the Uninstall button still works). |
| [ ] | 0046 | `0046_removed_ai_catalog_purge.sql` | V5 Part 27: permanent Delete for Removed Providers & Models (`admin_purge_removed_ai_provider`, `admin_purge_removed_ai_model`; Admin only, archived rows only). Run it before using the new Delete buttons; without it they show a clear message and change nothing. |
| [ ] | 0047 | `0047_addon_tools_stock_browser_permissions.sql` | v1.0.5: lets the catalog accept the `market.browse` and `ai.image_prompt` permissions (Stock Browser). Also run it on a live database, then redeploy the `addon-tools-publish` Edge Function. Not needed for Developer (local) import. |
| [ ] | 0048 | `0048_addon_tools_contrib_edit_permission.sql` | Addon Tools: the contrib.edit permission (META Editor). Run after 0047, then redeploy addon-tools-publish. |
| [ ] | 0049 | `0049_addon_tools_ai_metadata_permission.sql` | Addon Tools: the ai.metadata permission (META Editor). Run after 0048, then redeploy addon-tools-publish. |

Numbers written inside the files ("Run AFTER 0031", "needs 0013") are the OLD numbers; the file name and this table are the new order.

Checked on a throw-away PostgreSQL: the old chain after `V8_00_REMOVE_OLD.sql` and this list give the same tables, columns, constraints, indexes, functions (text and grants), triggers, policies, page rows and app settings. Not checked: a real Supabase project.
