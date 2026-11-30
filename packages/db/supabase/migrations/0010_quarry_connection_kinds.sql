-- Quarry integrations an organization can connect with its own keys, next to the AI providers:
--   search      a web search API (Serper, Brave)
--   apify       Apify, for pages a plain fetch and a browser cannot read (only when the plan allows it)
--   enrichment  a data provider that finds contact details for people (Phase 2)
-- Enum values added here are not used in this migration, so it is safe to run in one transaction.
alter type connection_kind add value if not exists 'search';
alter type connection_kind add value if not exists 'apify';
alter type connection_kind add value if not exists 'enrichment';
