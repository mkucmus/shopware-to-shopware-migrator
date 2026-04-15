import { readFileSync } from "node:fs";
import { ShopwareClient } from "./client.js";
import { cleanEntity } from "./entities.js";

const config = JSON.parse(readFileSync("config.json", "utf-8"));
const source = new ShopwareClient(config.source, "source");
await source.authenticate();

const pages = await source.fetchAll("cms_page", {
  filter: [{ type: "equals", field: "id", value: "019b8aede1ed770c815ebec96b83ca40" }],
  associations: { sections: { associations: { blocks: { associations: { slots: {} } } } } },
});

const stripFields = ["locked", "previewMedia", "previewMediaId", "categories", "products", "landingPages", "data", "fieldConfig"];
const cleaned = cleanEntity(pages[0], stripFields);

// Dump section[1].blocks[0].slots[0] to see what's actually sent
const sections = cleaned.sections as Record<string, unknown>[];
const slot = (sections[1]?.blocks as Record<string, unknown>[])?.[0]?.slots as Record<string, unknown>[];
if (slot?.[0]) {
  console.log(JSON.stringify(slot[0], null, 2));
}
