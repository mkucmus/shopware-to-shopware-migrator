# Agents

## Project overview

CLI migration tool that transfers Shopware 6 catalog data (products, categories, media, CMS layouts, sales channels) between two instances via the Admin API. Written in TypeScript, executed with `tsx`.

## Architecture

- `src/client.ts` — `ShopwareClient` class: authentication (OAuth2 client credentials), paginated search (`fetchAll`), sync API (`sync`), and media upload (`uploadMediaFromUrl`)
- `src/entities.ts` — Entity configuration and tiered migration order (`buildMigrationTiers`), field cleaning (`cleanEntity`), scope filtering by sales channel
- `src/migrate.ts` — Main entry point: config loading, ID map building, tiered entity migration loop, media migration, summary output
- `src/media.ts` — Binary media file transfer with concurrency control
- `config.example.json` — Template config; `config.json` (gitignored) holds real credentials

## Key concepts

- **Tiers**: Entities are migrated in dependency order (e.g. tax before product, category before product visibility)
- **ID mapping**: Built-in entities (currency, language, country, payment/shipping methods) are matched by business key (ISO code, locale, technical name) and remapped so foreign keys resolve correctly on the target
- **Scoping**: When `salesChannelIds` is set, only categories in those navigation trees and products with visibility in those channels are migrated
- **Sync API**: All writes use Shopware's `_action/sync` endpoint with `upsert` action and queued indexing

## Development

```bash
npm install
npm run migrate       # full run
npm run dry-run       # read-only
npm run migrate -- --test 5   # limit 5 records per entity
```

## Conventions

- No external dependencies beyond `tsx` and `typescript` — uses Node.js built-in `fetch`
- Entity configs are declarative (associations, filters, strip fields) — add new entities to the tiers array in `entities.ts`
- `config.json` must never be committed (contains API secrets)
