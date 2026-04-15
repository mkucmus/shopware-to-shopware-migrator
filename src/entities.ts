import type { SearchBody, SearchFilter, SearchSort } from "./client.js";

export interface EntityConfig {
  entity: string;
  /** Associations to include when fetching from source */
  associations?: Record<string, SearchBody>;
  /** Filters applied when fetching (e.g. parentId = null for parent products) */
  filter?: SearchFilter[];
  /** Sort order when fetching */
  sort?: SearchSort[];
  /** Fields to strip before upserting to target */
  stripFields?: string[];
  /** Label for logging */
  label?: string;
  /** Skip by default (base data that already exists on target) */
  skipByDefault?: boolean;
  /** M2M associations to reduce to just [{ id }] references */
  idOnlyAssociations?: string[];
}

/**
 * Fields that are read-only / computed and must be stripped before upsert.
 */
const GLOBAL_STRIP_FIELDS = [
  "createdAt",
  "updatedAt",
  "extensions",
  "_uniqueIdentifier",
  "versionId",
  "translated",
  "apiAlias",
  "customFields", // only strip if null — handled in cleanEntity
  // Write-protected / system-scope fields
  "autoIncrement",
  "childCount",
  "fileSize",
  "metaData",
  "mediaType",
  "mimeType",
  "fileExtension",
  "fileName",
  "uploadedAt",
  "thumbnails",
  "hasFile",
  "private",
  "distinguishableName",
  "invalid",
  "areas",
  "level",
  "breadcrumb",
  "displayGroup",
  "paymentMethodIds",
  "countryIds",
  "currencyIds",
  "languageIds",
  "shippingMethodIds",
  "translations",
];

/**
 * Remove read-only fields from entity data before upserting.
 */
export function cleanEntity(
  data: Record<string, unknown>,
  extraStrip: string[] = [],
  allowedLanguageIds?: Set<string>,
): Record<string, unknown> {
  const stripped = { ...data };
  const fieldsToRemove = [...GLOBAL_STRIP_FIELDS, ...extraStrip];

  for (const field of fieldsToRemove) {
    if (field === "customFields") {
      // only remove if null/empty, keep actual custom field data
      if (
        stripped[field] === null ||
        stripped[field] === undefined ||
        (typeof stripped[field] === "object" &&
          Object.keys(stripped[field] as object).length === 0)
      ) {
        delete stripped[field];
      }
    } else {
      delete stripped[field];
    }
  }

  // CMS slot config: ensure every config entry has a "value" key
  if (stripped.slot !== undefined && stripped.config && typeof stripped.config === "object" && !Array.isArray(stripped.config)) {
    for (const entry of Object.values(stripped.config as Record<string, unknown>)) {
      if (entry && typeof entry === "object" && !Array.isArray(entry) && !("value" in (entry as Record<string, unknown>))) {
        (entry as Record<string, unknown>).value = null;
      }
    }
  }

  // Filter translations to only include languages that exist on target
  if (allowedLanguageIds && Array.isArray(stripped.translations)) {
    stripped.translations = (stripped.translations as Record<string, unknown>[]).filter(
      (t) => allowedLanguageIds.has(t.languageId as string),
    );
  }

  // Remove null association fields (read-only associations returned as null)
  for (const [key, value] of Object.entries(stripped)) {
    if (value === null && key !== "parentId" && key !== "coverId" && key !== "mediaId" && key !== "cmsPageId") {
      delete stripped[key];
      continue;
    }

    // Recursively clean nested entities and structs
    if (Array.isArray(value)) {
      stripped[key] = value.map((item) =>
        typeof item === "object" && item !== null
          ? cleanEntity(item as Record<string, unknown>, extraStrip, allowedLanguageIds)
          : item,
      );
    } else if (typeof value === "object" && value !== null) {
      // Clean all nested objects (entities and value objects like rounding configs)
      stripped[key] = cleanEntity(
        value as Record<string, unknown>,
        extraStrip,
        allowedLanguageIds,
      );
    }
  }

  // CMS slot config: ensure every entry has a "value" key (DAL requires it for translations)
  // Must run AFTER recursion since recursive clean replaces config with a new object
  if (stripped.config && typeof stripped.config === "object" && stripped.slot !== undefined) {
    const config = stripped.config as Record<string, Record<string, unknown>>;
    for (const [, entry] of Object.entries(config)) {
      if (entry && typeof entry === "object" && !("value" in entry)) {
        entry.value = null;
      }
    }
  }

  return stripped;
}

/**
 * Scoping context resolved at runtime when salesChannelIds are configured.
 * Provides the IDs needed to filter categories and products.
 */
export interface ScopeContext {
  salesChannelIds: string[];
  categoryIds: string[];
  productIds: string[];
}

/**
 * Build migration tiers, optionally scoped to specific sales channels.
 */
export function buildMigrationTiers(scope?: ScopeContext): EntityConfig[][] {
  const scFilter = scope
    ? [{ type: "equalsAny" as const, field: "id", value: scope.salesChannelIds }]
    : undefined;

  const categoryFilter = scope
    ? [{ type: "equalsAny" as const, field: "id", value: scope.categoryIds }]
    : undefined;

  const parentProductFilter: SearchFilter[] = [
    { type: "equals", field: "parentId", value: null },
    ...(scope
      ? [{ type: "equalsAny" as const, field: "id", value: scope.productIds }]
      : []),
  ];

  const variantProductFilter: SearchFilter[] = [
    { type: "not", field: "parentId", value: null },
    ...(scope
      ? [{ type: "equalsAny" as const, field: "parentId", value: scope.productIds }]
      : []),
  ];

  return [
  // Tier 0: Base entities — pre-installed on every Shopware, skip by default
  [
    { entity: "currency", skipByDefault: true },
    { entity: "tax" },
    { entity: "locale", skipByDefault: true },
  ],

  [
    {
      entity: "language",
      associations: { locale: {}, translationCode: {} },
      sort: [{ field: "parentId", order: "ASC" }],
      skipByDefault: true,
    },
  ],

  // Tier 1: Also pre-installed base data
  [
    { entity: "country", skipByDefault: true },
    { entity: "unit" },
    { entity: "delivery_time" },
    { entity: "customer_group", skipByDefault: true },
    { entity: "sales_channel_type", skipByDefault: true },
    { entity: "number_range_type", skipByDefault: true },
  ],

  // Tier 2: Media infrastructure
  [
    { entity: "media_default_folder", skipByDefault: true },
    {
      entity: "media_folder",
      associations: { configuration: { associations: { mediaThumbnailSizes: {} } } },
      sort: [{ field: "path", order: "ASC" }],
      skipByDefault: true,
    },
  ],

  // Tier 2.5: Media entities (no files yet, just DB records)
  [
    {
      entity: "media",
      label: "media (entity records)",
      stripFields: [
        "mediaFolderId",
        "mediaFolder",
        "userId",
        "user",
        "tags",
        "url",
        "path",
      ],
    },
  ],

  // Tier 3: Rules, payment, shipping — pre-installed
  [
    {
      entity: "rule",
      associations: { conditions: {} },
      skipByDefault: true,
    },
  ],
  [
    {
      entity: "payment_method",
      skipByDefault: true,
    },
    {
      entity: "shipping_method",
      skipByDefault: true,
    },
  ],

  // Tier 4: Product building blocks
  [
    {
      entity: "property_group",
      associations: {
                options: { associations: { translations: {} } },
      },
      stripFields: ["mediaId", "media"],
    },
    {
      entity: "product_manufacturer",
      associations: { translations: {} },
      stripFields: ["mediaId", "media"],
    },
  ],

  // Tier 5: CMS pages (before categories, which reference cmsPageId)
  [
    {
      entity: "cms_page",
      label: "cms_page (layouts)",
      filter: scope ? [
        {
          type: "multi",
          operator: "or",
          queries: [
            { type: "contains", field: "name", value: "Figma" },
            { type: "contains", field: "name", value: "Lumora" },
            { type: "contains", field: "name", value: "lumora" },
            { type: "contains", field: "name", value: "Candle" },
          ],
        },
      ] : undefined,
      associations: {
        sections: {
          associations: {
            blocks: {
              associations: {
                slots: {},
              },
            },
          },
        },
      },
      stripFields: [
        "locked",
        "previewMedia",
        "previewMediaId",
        "categories",
        "products",
        "landingPages",
        "data",
        "fieldConfig",
      ],
    },
  ],

  // Tier 6: Categories (tree, parents first)
  [
    {
      entity: "category",
      associations: {
                tags: {},
      },
      filter: categoryFilter,
      sort: [{ field: "level", order: "ASC" }],
      stripFields: [
        "path",
        "breadcrumb",
        "children",
        "nestedProducts",
        "products",
        "navigationSalesChannels",
        "footerSalesChannels",
        "serviceSalesChannels",
        "media",
        "cmsPage",
        "cmsPageId",
        "productStreamId",
        "productStream",
      ],
    },
  ],

  // Tier 6: Products — parents first, then variants
  [
    {
      entity: "product",
      label: "product (parents)",
      filter: parentProductFilter,
      associations: {
                prices: {},
        media: {},
        properties: {},
        tags: {},
        configuratorSettings: { associations: { option: {} } },
        crossSellings: {
          associations: { assignedProducts: {} },
        },
      },
      stripFields: [
        "availableStock",
        "available",
        "ratingAverage",
        "categoryTree",
        "categoryIds",
        "propertyIds",
        "optionIds",
        "tagIds",
        "streamIds",
        "states",
        "children",
        "featureSetId",
        "featureSet",
        "visibilities",
        "sales",
        "cheapestPrice",
        "cheapestPriceContainer",
        "cover",
        "cmsPage",
        "cmsPageId",
      ],
    },
  ],
  [
    {
      entity: "product",
      label: "product (variants)",
      filter: variantProductFilter,
      associations: {
                prices: {},
        media: {},
        options: {},
        properties: {},
      },
      stripFields: [
        "availableStock",
        "available",
        "ratingAverage",
        "categoryTree",
        "categoryIds",
        "propertyIds",
        "optionIds",
        "tagIds",
        "streamIds",
        "states",
        "sales",
        "cheapestPrice",
        "cheapestPriceContainer",
        "cover",
        "cmsPage",
        "cmsPageId",
        "featureSetId",
        "featureSet",
        "visibilities",
      ],
    },
  ],

  // Tier 7: Sales channels
  [
    {
      entity: "sales_channel",
      filter: scFilter,
      stripFields: [
        "domains",
        "mailHeaderFooter",
        "analytics",
        "customers",
        "orders",
        "systemConfigs",
        "productVisibilities",
        "wishlists",
        "numberRangeSalesChannels",
        "promotionSalesChannels",
        "documentBaseConfigSalesChannels",
        "productReviews",
        "seoUrls",
        "seoUrlTemplates",
        "mainCategories",
        "productExports",
        "boundCustomers",
        "newsletterRecipients",
        "homeCmsPage",
        "homeCmsPageId",
        // Don't sync M2M assignments — keep target defaults
        "currencies",
        "countries",
        "paymentMethods",
        "shippingMethods",
      ],
    },
  ],

  // Tier 8: Product visibilities (after sales channel exists)
  [
    {
      entity: "product_visibility",
      label: "product visibility",
      filter: scope
        ? [{ type: "equalsAny" as const, field: "salesChannelId", value: scope.salesChannelIds }]
        : undefined,
    },
  ],
  ];
}
