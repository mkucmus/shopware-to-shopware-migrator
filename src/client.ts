export interface ClientConfig {
  url: string;
  clientId: string;
  clientSecret: string;
}

interface AuthToken {
  accessToken: string;
  expiresAt: number;
}

export interface SyncOperation {
  key: string;
  entity: string;
  action: "upsert" | "delete";
  payload: Record<string, unknown>[];
}

export interface SearchFilter {
  type: string;
  field?: string;
  value?: unknown;
  operator?: "and" | "or";
  queries?: SearchFilter[];
}

export interface SearchSort {
  field: string;
  order: "ASC" | "DESC";
}

export interface SearchBody {
  page?: number;
  limit?: number;
  filter?: SearchFilter[];
  sort?: SearchSort[];
  associations?: Record<string, SearchBody>;
  "total-count-mode"?: number;
}

export class ShopwareClient {
  private token: AuthToken | null = null;
  private label: string;

  constructor(
    private config: ClientConfig,
    label: string = "client",
  ) {
    this.label = label;
  }

  async authenticate(): Promise<void> {
    const res = await fetch(`${this.config.url}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `[${this.label}] Auth failed (${res.status}): ${text}`,
      );
    }

    const data = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };
    this.token = {
      accessToken: data.access_token,
      // refresh 60s before expiry
      expiresAt: Date.now() + (data.expires_in - 60) * 1000,
    };

    console.log(`[${this.label}] Authenticated successfully`);
  }

  private async ensureAuth(): Promise<string> {
    if (!this.token || Date.now() >= this.token.expiresAt) {
      await this.authenticate();
    }
    return this.token!.accessToken;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const token = await this.ensureAuth();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...extraHeaders,
    };

    let requestBody: BodyInit | undefined;

    if (body instanceof Buffer) {
      requestBody = body;
    } else if (body !== undefined && body !== null) {
      headers["Content-Type"] = "application/json";
      requestBody = JSON.stringify(body);
    }

    const res = await fetch(`${this.config.url}${path}`, {
      method,
      headers,
      body: requestBody,
    });

    return res;
  }

  /**
   * Fetch all entities of a type from the search endpoint, auto-paginating.
   */
  async fetchAll(
    entity: string,
    searchBody: SearchBody = {},
    limit = 500,
  ): Promise<Record<string, unknown>[]> {
    const results: Record<string, unknown>[] = [];
    let page = 1;

    while (true) {
      const body: SearchBody = {
        ...searchBody,
        page,
        limit,
        "total-count-mode": 1,
      };

      const urlEntity = entity.replaceAll("_", "-");
      const res = await this.request("POST", `/api/search/${urlEntity}`, body);

      if (!res.ok) {
        const text = await res.text();
        throw new Error(
          `[${this.label}] Search ${entity} failed (${res.status}): ${text}`,
        );
      }

      const data = (await res.json()) as {
        data: Record<string, unknown>[];
        total: number;
      };

      results.push(...data.data);

      const total = data.total;
      if (results.length >= total || data.data.length === 0) {
        break;
      }

      page++;
    }

    return results;
  }

  /**
   * Send a sync (upsert/delete) request to the target.
   */
  async sync(operations: SyncOperation[]): Promise<{
    success: boolean;
    errors: unknown[];
  }> {
    const res = await this.request("POST", "/api/_action/sync", operations, {
      "indexing-behavior": "use-indexing-queue",
    });

    if (!res.ok) {
      const text = await res.text();
      return {
        success: false,
        errors: [
          `Sync failed (${res.status}): ${text.substring(0, 500)}`,
        ],
      };
    }

    const data = (await res.json()) as Record<string, unknown>;
    return { success: true, errors: [] };
  }

  /**
   * Upload a media file to the target instance.
   * Downloads from sourceUrl, then uploads the binary to the target.
   */
  async uploadMediaFromUrl(
    mediaId: string,
    sourceUrl: string,
    fileName: string,
    extension: string,
  ): Promise<boolean> {
    // Download the file from source
    const downloadRes = await fetch(sourceUrl);
    if (!downloadRes.ok) {
      console.error(
        `  Failed to download media ${mediaId} from ${sourceUrl}: ${downloadRes.status}`,
      );
      return false;
    }

    const fileBuffer = Buffer.from(await downloadRes.arrayBuffer());
    const contentType =
      downloadRes.headers.get("content-type") || "application/octet-stream";

    // Upload to target
    const encodedFileName = encodeURIComponent(fileName);
    const encodedExtension = encodeURIComponent(extension);
    const path = `/api/_action/media/${mediaId}/upload?fileName=${encodedFileName}&extension=${encodedExtension}`;

    const token = await this.ensureAuth();
    const res = await fetch(`${this.config.url}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": contentType,
      },
      body: fileBuffer,
    });

    if (!res.ok) {
      const text = await res.text();
      console.error(
        `  Failed to upload media ${mediaId} (${res.status}): ${text.substring(0, 200)}`,
      );
      return false;
    }

    return true;
  }
}
