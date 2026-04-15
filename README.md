# Shopware-to-Shopware Migrator

CLI tool for migrating catalog data between two Shopware 6 instances using the Admin API. Transfers products, categories, media, CMS layouts, sales channels, and their dependencies — preserving UUIDs and entity relationships.

## How it works

The migrator connects to a **source** and **target** Shopware instance via integration API credentials. It fetches entities from the source, strips read-only/computed fields, remaps IDs for built-in entities (currencies, languages, countries, etc.), and upserts them on the target using the Sync API.

Migration runs in **tiers** to respect entity dependencies:

1. Base data (currencies, taxes, languages, countries)
2. Media infrastructure (folders, media records)
3. Rules, payment & shipping methods
4. Property groups, manufacturers
5. CMS layouts (pages, sections, blocks, slots)
6. Categories (ordered by tree level)
7. Products (parents first, then variants with options/prices/media)
8. Sales channels & product visibilities
9. Media file uploads (binary transfer)

Entities that already exist on the target (matched by ID) are skipped automatically.

## Prerequisites

- Node.js 18+
- Two Shopware 6 instances with [Integration](https://docs.shopware.com/en/shopware-6-en/settings/system/integrationen) API credentials (client ID + secret)

## Setup

```bash
npm install
cp config.example.json config.json
```

Edit `config.json` with your source and target credentials:

```json
{
  "source": {
    "url": "https://source-shop.example.com",
    "clientId": "INTEGRATION_ACCESS_KEY",
    "clientSecret": "INTEGRATION_SECRET"
  },
  "target": {
    "url": "https://target-shop.example.com",
    "clientId": "INTEGRATION_ACCESS_KEY",
    "clientSecret": "INTEGRATION_SECRET"
  },
  "batchSize": 50,
  "mediaUploadConcurrency": 5
}
```

## Usage

```bash
# Dry run — fetches from source, logs what would be synced, writes nothing
npm run dry-run

# Full migration
npm run migrate
```

### Options

| Flag | Description |
|---|---|
| `--dry-run` | Read-only mode, no writes to target |
| `--test N` | Limit each entity to N records (skip media uploads) |
| `--include-base` | Also migrate base data (currencies, languages, countries, etc.) that is normally skipped because it already exists on fresh installs |

### Scoping to specific sales channels

Add `salesChannelIds` to your config to migrate only categories and products visible in those channels:

```json
{
  "salesChannelIds": ["uuid-of-sales-channel-1", "uuid-of-sales-channel-2"]
}
```

### Explicit ID mappings

When source and target have matching entities under different UUIDs (e.g. different sales channel IDs), add explicit mappings:

```json
{
  "idMappings": {
    "source-uuid": "target-uuid"
  }
}
```

The migrator also auto-maps built-in entities (currencies by ISO code, languages by locale, countries by ISO, payment/shipping methods by technical name).

## Error handling

- Failed batches are retried once after a 2-second delay
- Errors are logged to `migration-errors.log`
- A summary table is printed at the end with record counts and error counts per entity

## License

MIT
