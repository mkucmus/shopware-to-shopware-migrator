import { readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ShopwareClient, type SyncOperation, type SearchBody } from "./client.js";
import { buildMigrationTiers, cleanEntity, type EntityConfig, type ScopeContext } from "./entities.js";
import { migrateMediaFiles } from "./media.js";

interface Config {
  source: { url: string; clientId: string; clientSecret: string };
  target: { url: string; clientId: string; clientSecret: string };
  batchSize: number;
  mediaUploadConcurrency: number;
  salesChannelIds?: string[];
  /** Explicit source->target ID mappings (e.g. sales channel Figma -> Storefront) */
  idMappings?: Record<string, string>;
}

const ERROR_LOG = resolve(process.cwd(), "migration-errors.log");

function logError(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  appendFileSync(ERROR_LOG, line);
}

function chunk<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

/**
 * Map of source IDs to target IDs for entities that already exist on target
 * with different UUIDs (matched by business key like isoCode).
 */
type IdMap = Record<string, string>;

/**
 * Build ID maps by matching source and target entities on a business key.
 */
async function buildIdMaps(
  source: ShopwareClient,
  target: ShopwareClient,
  explicitMappings?: Record<string, string>,
): Promise<IdMap> {
  const map: IdMap = { ...explicitMappings };

  const [
    sourceCurrencies, targetCurrencies,
    sourceLanguages, targetLanguages,
    sourcePaymentMethods, targetPaymentMethods,
    sourceShippingMethods, targetShippingMethods,
  ] = await Promise.all([
    source.fetchAll("currency"),
    target.fetchAll("currency"),
    source.fetchAll("language", { associations: { locale: {} } }),
    target.fetchAll("language", { associations: { locale: {} } }),
    source.fetchAll("payment_method"),
    target.fetchAll("payment_method"),
    source.fetchAll("shipping_method"),
    target.fetchAll("shipping_method"),
  ]);

  // Country: match by iso
  let countryMapped = 0;
  const [sourceCountries, targetCountries, sourceCustomerGroups, targetCustomerGroups] = await Promise.all([
    source.fetchAll("country"),
    target.fetchAll("country"),
    source.fetchAll("customer_group"),
    target.fetchAll("customer_group"),
  ]);
  const targetCountryByIso = new Map(
    targetCountries.map((c) => [c.iso as string, c.id as string]),
  );
  for (const sc of sourceCountries) {
    const targetId = targetCountryByIso.get(sc.iso as string);
    if (targetId && targetId !== sc.id) {
      map[sc.id as string] = targetId;
      countryMapped++;
    }
  }

  // Customer group: match by name (there's usually just "Standard" / "Net")
  const targetCgByName = new Map(
    targetCustomerGroups.map((g) => [g.name as string, g.id as string]),
  );
  for (const sg of sourceCustomerGroups) {
    const targetId = targetCgByName.get(sg.name as string);
    if (targetId && targetId !== sg.id) {
      map[sg.id as string] = targetId;
    }
  }

  // Currency: match by isoCode
  let currencyMapped = 0;
  const targetCurrencyByIso = new Map(
    targetCurrencies.map((c) => [c.isoCode as string, c.id as string]),
  );
  for (const sc of sourceCurrencies) {
    const targetId = targetCurrencyByIso.get(sc.isoCode as string);
    if (targetId && targetId !== sc.id) {
      map[sc.id as string] = targetId;
      currencyMapped++;
    }
  }

  // Language: match by locale code, then fall back to language prefix (en-US -> en-GB)
  let languageMapped = 0;
  const targetLangByLocale = new Map<string, string>();
  const targetLangByPrefix = new Map<string, string>();
  for (const l of targetLanguages) {
    const locale = l.locale as Record<string, unknown> | null;
    const code = locale?.code as string ?? "";
    targetLangByLocale.set(code, l.id as string);
    const prefix = code.split("-")[0];
    if (!targetLangByPrefix.has(prefix)) {
      targetLangByPrefix.set(prefix, l.id as string);
    }
  }
  for (const sl of sourceLanguages) {
    const locale = sl.locale as Record<string, unknown> | null;
    const code = locale?.code as string ?? "";
    const prefix = code.split("-")[0];
    const targetId = targetLangByLocale.get(code) ?? targetLangByPrefix.get(prefix);
    if (targetId && targetId !== sl.id) {
      map[sl.id as string] = targetId;
      languageMapped++;
    }
  }

  // Payment method: match by technicalName
  let paymentMapped = 0;
  const targetPaymentByName = new Map(
    targetPaymentMethods
      .filter((p) => p.technicalName)
      .map((p) => [p.technicalName as string, p.id as string]),
  );
  for (const sp of sourcePaymentMethods) {
    if (!sp.technicalName) continue;
    const targetId = targetPaymentByName.get(sp.technicalName as string);
    if (targetId && targetId !== sp.id) {
      map[sp.id as string] = targetId;
      paymentMapped++;
    }
  }

  // Shipping method: match by technicalName
  let shippingMapped = 0;
  const targetShippingByName = new Map(
    targetShippingMethods
      .filter((s) => s.technicalName)
      .map((s) => [s.technicalName as string, s.id as string]),
  );
  for (const ss of sourceShippingMethods) {
    if (!ss.technicalName) continue;
    const targetId = targetShippingByName.get(ss.technicalName as string);
    if (targetId && targetId !== ss.id) {
      map[ss.id as string] = targetId;
      shippingMapped++;
    }
  }

  // Sales channel: match by name or accessKey
  let scMapped = 0;
  const [sourceSalesChannels, targetSalesChannels] = await Promise.all([
    source.fetchAll("sales_channel"),
    target.fetchAll("sales_channel"),
  ]);
  const targetScByName = new Map(
    targetSalesChannels.map((s) => [s.name as string, s.id as string]),
  );
  const targetScByAccessKey = new Map(
    targetSalesChannels.map((s) => [s.accessKey as string, s.id as string]),
  );
  for (const sc of sourceSalesChannels) {
    const targetId = targetScByName.get(sc.name as string)
      ?? targetScByAccessKey.get(sc.accessKey as string);
    if (targetId && targetId !== sc.id) {
      map[sc.id as string] = targetId;
      scMapped++;
      console.log(`    SC "${sc.name}" (${sc.id}) -> ${targetId}`);
    }
  }

  console.log(`  Mapped: ${currencyMapped} currencies, ${languageMapped} languages, ${paymentMapped} payments, ${shippingMapped} shipping, ${countryMapped} countries, ${scMapped} sales channels`);

  return map;
}

/**
 * Recursively replace all mapped source IDs with target IDs in entity data.
 */
function applyIdMap(
  data: Record<string, unknown>,
  idMap: IdMap,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "string" && idMap[value]) {
      result[key] = idMap[value];
    } else if (Array.isArray(value)) {
      result[key] = value.map((item) => {
        if (typeof item === "object" && item !== null) {
          return applyIdMap(item as Record<string, unknown>, idMap);
        }
        return typeof item === "string" && idMap[item] ? idMap[item] : item;
      });
    } else if (typeof value === "object" && value !== null) {
      result[key] = applyIdMap(value as Record<string, unknown>, idMap);
    } else {
      result[key] = value;
    }
  }
  return result;
}

async function migrateEntity(
  source: ShopwareClient,
  target: ShopwareClient,
  config: EntityConfig,
  batchSize: number,
  dryRun: boolean,
  testLimit = 0,
  allowedLanguageIds?: Set<string>,
  idMap?: IdMap,
): Promise<{ entity: string; total: number; errors: number }> {
  const label = config.label || config.entity;
  console.log(`\n  Fetching ${label} from source...`);

  const searchBody: SearchBody = {};
  if (config.associations) searchBody.associations = config.associations;
  if (config.filter) searchBody.filter = config.filter;
  if (config.sort) searchBody.sort = config.sort;

  let entities: Record<string, unknown>[];
  try {
    entities = await source.fetchAll(config.entity, searchBody);
  } catch (err) {
    const msg = `Failed to fetch ${label}: ${err}`;
    console.error(`  ${msg}`);
    logError(msg);
    return { entity: label, total: 0, errors: 1 };
  }

  if (testLimit && entities.length > testLimit) {
    entities = entities.slice(0, testLimit);
    console.log(`  Fetched ${entities.length} ${label} records (capped by --test ${testLimit})`);
  } else {
    console.log(`  Fetched ${entities.length} ${label} records`);
  }

  if (entities.length === 0) {
    return { entity: label, total: 0, errors: 0 };
  }

  if (dryRun) {
    console.log(`  [DRY RUN] Would sync ${entities.length} ${label} records in ${Math.ceil(entities.length / batchSize)} batches`);
    return { entity: label, total: entities.length, errors: 0 };
  }

  // Clean entities — strip computed/read-only fields
  const cleaned = entities.map((e) => {
    const c = cleanEntity(e, config.stripFields || [], allowedLanguageIds);

    // Reduce M2M associations to just [{ id }]
    if (config.idOnlyAssociations) {
      for (const assoc of config.idOnlyAssociations) {
        if (Array.isArray(c[assoc])) {
          c[assoc] = (c[assoc] as Record<string, unknown>[]).map((item) => ({ id: item.id }));
        }
      }
    }

    return c;
  });

  // Apply ID mapping (e.g. source currencyId -> target currencyId)
  const mapped = idMap && Object.keys(idMap).length > 0
    ? cleaned.map((e) => applyIdMap(e, idMap))
    : cleaned;

  // Sales channel: ensure languageId is in the languages list (required by validation)
  if (config.entity === "sales_channel") {
    for (const sc of mapped) {
      if (sc.languageId) {
        sc.languages = [{ id: sc.languageId }];
      }
    }
  }

  // Filter out entities whose IDs were mapped to target (they already exist)
  let filtered = idMap
    ? mapped.filter((e) => !idMap[e.id as string])
    : mapped;

  // Check which entities already exist on target — only sync missing ones
  if (filtered.length > 0 && !dryRun) {
    const ids = filtered.map((e) => e.id as string);
    try {
      const existing = await target.fetchAll(config.entity, {
        filter: [{ type: "equalsAny", field: "id", value: ids }],
        limit: ids.length,
      });
      const existingIds = new Set(existing.map((e) => e.id as string));
      const before = filtered.length;
      filtered = filtered.filter((e) => !existingIds.has(e.id as string));
      if (before > filtered.length) {
        console.log(`  Skipping ${before - filtered.length} already-existing records on target`);
      }
    } catch {
      // If check fails (e.g. entity not searchable), proceed with all
    }
  }

  if (filtered.length < cleaned.length && filtered.length > 0) {
    console.log(`  Will sync ${filtered.length} of ${cleaned.length} records`);
  }

  if (filtered.length === 0) {
    return { entity: label, total: entities.length, errors: 0 };
  }

  // Chunk and sync
  const batches = chunk(filtered, batchSize);
  let errorCount = 0;

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const operation: SyncOperation = {
      key: `${config.entity}-batch-${i}`,
      entity: config.entity,
      action: "upsert",
      payload: batch,
    };

    const result = await target.sync([operation]);

    if (!result.success) {
      errorCount++;
      const msg = `${label} batch ${i + 1}/${batches.length} failed: ${JSON.stringify(result.errors).substring(0, 500)}`;
      console.error(`  ${msg}`);
      logError(msg);

      // Retry once after 2s
      await new Promise((r) => setTimeout(r, 2000));
      const retry = await target.sync([operation]);
      if (!retry.success) {
        const retryMsg = `${label} batch ${i + 1} retry also failed`;
        console.error(`  ${retryMsg}`);
        logError(retryMsg);
      } else {
        errorCount--; // recovered
        console.log(`  ${label} batch ${i + 1} succeeded on retry`);
      }
    }

    process.stdout.write(
      `\r  Synced ${label}: batch ${i + 1}/${batches.length}`,
    );
  }

  console.log(
    `\n  ${label}: ${entities.length} records synced${errorCount > 0 ? `, ${errorCount} batch errors` : ""}`,
  );

  return { entity: label, total: entities.length, errors: errorCount };
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const testIdx = process.argv.indexOf("--test");
  const testLimit = testIdx !== -1 ? Number.parseInt(process.argv[testIdx + 1], 10) : 0;
  const includeBase = process.argv.includes("--include-base");

  // Load config
  const configArg = process.argv.find((a) => !a.startsWith("--") && a.endsWith(".json"));
  const configPath = configArg || resolve(process.cwd(), "config.json");
  let rawConfig: string;
  try {
    rawConfig = readFileSync(configPath, "utf-8");
  } catch {
    console.error(
      `Failed to load config from ${configPath}. Copy config.example.json to config.json and fill in your credentials.`,
    );
    process.exit(1);
  }
  const config: Config = JSON.parse(rawConfig);

  // Reset error log
  writeFileSync(ERROR_LOG, `Migration started at ${new Date().toISOString()}\n`);

  console.log("=== Shopware 6 Catalog Migration ===");
  console.log(`Source: ${config.source.url}`);
  console.log(`Target: ${config.target.url}`);
  console.log(`Batch size: ${config.batchSize}`);
  if (dryRun) console.log("Mode: DRY RUN (no writes to target)");
  if (testLimit) console.log(`Mode: TEST (limit ${testLimit} per entity)`);
  console.log();

  // Create clients
  const source = new ShopwareClient(config.source, "source");
  const target = new ShopwareClient(config.target, "target");

  // Authenticate
  await source.authenticate();
  if (!dryRun) {
    await target.authenticate();
  }

  // Fetch target language IDs to filter translations
  let allowedLanguageIds: Set<string> | undefined;
  let idMap: IdMap | undefined;
  if (!dryRun) {
    console.log("Fetching target languages...");
    const targetLanguages = await target.fetchAll("language");
    allowedLanguageIds = new Set(targetLanguages.map((l) => l.id as string));
    console.log(`  Target has ${allowedLanguageIds.size} languages`);

    console.log("Building ID maps...");
    idMap = await buildIdMaps(source, target, config.idMappings);
  }

  // Resolve scope if specific sales channels are configured
  let scope: ScopeContext | undefined;

  if (config.salesChannelIds?.length) {
    console.log(`Scoping migration to ${config.salesChannelIds.length} sales channel(s)...`);

    // Fetch the sales channels to discover their category root IDs
    const salesChannels = await source.fetchAll("sales_channel", {
      filter: [{ type: "equalsAny", field: "id", value: config.salesChannelIds }],
      associations: { domains: {} },
    });

    if (salesChannels.length === 0) {
      console.error("No sales channels found for the configured IDs. Aborting.");
      process.exit(1);
    }

    for (const sc of salesChannels) {
      console.log(`  - ${sc.name as string} (${sc.id as string})`);
    }

    // Collect root category IDs from navigation/footer/service
    const rootCategoryIds = new Set<string>();
    for (const sc of salesChannels) {
      if (sc.navigationCategoryId) rootCategoryIds.add(sc.navigationCategoryId as string);
      if (sc.footerCategoryId) rootCategoryIds.add(sc.footerCategoryId as string);
      if (sc.serviceCategoryId) rootCategoryIds.add(sc.serviceCategoryId as string);
    }

    // Fetch ALL categories, then filter to those within the root trees
    // Categories have a `path` field like "|rootId|parentId|" — we match on root
    console.log("  Resolving category trees...");
    const allCategories = await source.fetchAll("category", {
      sort: [{ field: "level", order: "ASC" }],
    });

    const categoryIds = new Set<string>();
    for (const cat of allCategories) {
      const id = cat.id as string;
      const path = (cat.path as string) || "";
      // Include if it IS a root, or its path contains a root
      if (rootCategoryIds.has(id)) {
        categoryIds.add(id);
      } else {
        for (const rootId of rootCategoryIds) {
          if (path.includes(`|${rootId}|`)) {
            categoryIds.add(id);
            break;
          }
        }
      }
    }
    console.log(`  Found ${categoryIds.size} categories in scope`);

    // Fetch product IDs visible in these sales channels
    console.log("  Resolving product visibilities...");
    const visibilities = await source.fetchAll("product_visibility", {
      filter: [{ type: "equalsAny", field: "salesChannelId", value: config.salesChannelIds }],
    });

    const productIds = new Set<string>();
    for (const v of visibilities) {
      productIds.add(v.productId as string);
    }
    console.log(`  Found ${productIds.size} products in scope`);

    scope = {
      salesChannelIds: config.salesChannelIds,
      categoryIds: [...categoryIds],
      productIds: [...productIds],
    };
  }

  // Build tiers with scope applied
  const migrationTiers = buildMigrationTiers(scope);

  // Migrate entity tiers
  const summary: { entity: string; total: number; errors: number }[] = [];

  for (let tierIdx = 0; tierIdx < migrationTiers.length; tierIdx++) {
    const tier = migrationTiers[tierIdx];
    console.log(`\n--- Tier ${tierIdx} ---`);

    for (const entityConfig of tier) {
      if (entityConfig.skipByDefault && !includeBase) {
        console.log(`\n  Skipping ${entityConfig.label || entityConfig.entity} (base data, use --include-base to override)`);
        continue;
      }

      const result = await migrateEntity(
        source,
        target,
        entityConfig,
        config.batchSize,
        dryRun,
        testLimit,
        allowedLanguageIds,
        idMap,
      );
      summary.push(result);
    }
  }

  // Migrate media files
  console.log("\n--- Tier: Media Files ---");
  if (testLimit) {
    console.log("  [TEST] Skipping media file uploads in test mode");
    summary.push({ entity: "media (files)", total: 0, errors: 0 });
  } else if (dryRun) {
    const allMedia = await source.fetchAll("media");
    const withFiles = allMedia.filter(
      (m) => m.fileName && m.fileExtension && m.url,
    );
    console.log(`  [DRY RUN] Would upload ${withFiles.length} media files`);
    summary.push({ entity: "media (files)", total: withFiles.length, errors: 0 });
  } else {
    const mediaResult = await migrateMediaFiles(
      source,
      target,
      config.mediaUploadConcurrency,
    );
    summary.push({
      entity: "media (files)",
      total: mediaResult.success + mediaResult.failed,
      errors: mediaResult.failed,
    });
  }

  // Print summary
  console.log("\n\n=== Migration Summary ===");
  console.log("─".repeat(50));
  console.log(
    `${"Entity".padEnd(30)} ${"Count".padStart(8)} ${"Errors".padStart(8)}`,
  );
  console.log("─".repeat(50));

  let totalEntities = 0;
  let totalErrors = 0;

  for (const row of summary) {
    if (row.total > 0 || row.errors > 0) {
      console.log(
        `${row.entity.padEnd(30)} ${String(row.total).padStart(8)} ${String(row.errors).padStart(8)}`,
      );
      totalEntities += row.total;
      totalErrors += row.errors;
    }
  }

  console.log("─".repeat(50));
  console.log(
    `${"TOTAL".padEnd(30)} ${String(totalEntities).padStart(8)} ${String(totalErrors).padStart(8)}`,
  );

  if (totalErrors > 0) {
    console.log(`\nSee ${ERROR_LOG} for error details.`);
  }

  console.log("\nDone!");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
