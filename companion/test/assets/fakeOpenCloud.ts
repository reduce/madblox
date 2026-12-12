import {
  OPEN_CLOUD_UPLOAD_SCOPES,
  type ModerationStatus,
  type OpenCloudStatusResult,
  type OpenCloudTransport,
  type OpenCloudUploadInput,
  type OpenCloudUploadResult,
} from "../../src/assets/openCloud";

/**
 * Scripted fake Open Cloud transport (issue #7 tests). No network, no
 * credentials: upload returns a fixed asset id; moderation status walks
 * the supplied script (last entry repeats), so pending→approved and
 * rejected paths are deterministic.
 */
export interface FakeOpenCloudOptions {
  assetId?: string;
  /** Status returned immediately by uploadModel (default "pending"). */
  uploadStatus?: ModerationStatus;
  /** Statuses returned by successive getAssetStatus polls. */
  pollStatuses?: readonly (ModerationStatus | "unknown")[];
  triangleCount?: number;
  rejectReason?: string;
  /** Hook fired on each poll (cancel tests signal from here). */
  onPoll?: (pollCount: number) => void;
}

export class FakeOpenCloudTransport implements OpenCloudTransport {
  uploads = 0;
  polls = 0;
  lastUpload: OpenCloudUploadInput | null = null;
  private readonly opts: FakeOpenCloudOptions;

  constructor(opts: FakeOpenCloudOptions = {}) {
    this.opts = opts;
  }

  async uploadModel(input: OpenCloudUploadInput): Promise<OpenCloudUploadResult> {
    this.uploads += 1;
    this.lastUpload = input;
    return {
      assetId: this.opts.assetId ?? "123456789",
      operationId: "op-1",
      moderationStatus: this.opts.uploadStatus ?? "pending",
      ...(this.opts.triangleCount !== undefined ? { triangleCount: this.opts.triangleCount } : {}),
      scopes: OPEN_CLOUD_UPLOAD_SCOPES,
      raw: { fake: true },
    };
  }

  async getAssetStatus(assetId: string): Promise<OpenCloudStatusResult> {
    this.polls += 1;
    this.opts.onPoll?.(this.polls);
    const script = this.opts.pollStatuses ?? ["approved"];
    const status = script[Math.min(this.polls - 1, script.length - 1)] ?? "unknown";
    return {
      status,
      assetId,
      ...(this.opts.triangleCount !== undefined ? { triangleCount: this.opts.triangleCount } : {}),
      ...(status === "rejected" && this.opts.rejectReason ? { reason: this.opts.rejectReason } : {}),
      raw: { fake: true },
    };
  }
}
