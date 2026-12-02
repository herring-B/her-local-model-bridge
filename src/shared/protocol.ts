/** 本地模型桥协议与平台回包的类型（见 PROTOCOL.md）。 */

export const PROTOCOL_NAME = "local-model-bridge";
export const PROTOCOL_VERSION = 1;

export interface LocalModelParam {
  key: string;
  type?: string;
  min?: number;
  max?: number;
  options?: string[];
  max_count?: number;
  [key: string]: unknown;
}

export interface LocalModelCapabilities {
  image_refs?: boolean;
  video_refs?: boolean;
  audio_refs?: boolean;
  first_last_frame?: boolean;
  max_duration_s?: number;
  max_audio_refs?: number;
  aspect_ratios?: string[];
  [key: string]: unknown;
}

export interface LocalModel {
  code: string;
  name: string;
  mode: "video" | "image" | "audio" | "chat" | string;
  params: LocalModelParam[];
  capabilities: LocalModelCapabilities;
  adapter: { id: string; version: string };
}

export interface HealthResponse {
  protocol: typeof PROTOCOL_NAME;
  version: number;
  device_id: string | null;
  paired: boolean;
  models_ready: boolean;
  busy: number;
  queue: number;
}

export interface PairRequest {
  device_id: string;
  device_secret: string;
  pairing_code: string;
  platform_origin: string;
  api_base_url: string;
}

export interface GenerationRequest {
  job_id: string;
  claim_token: string;
}

export interface AssetRef {
  role: string;
  url: string;
}

export interface ClaimLimits {
  max_upload_bytes: number;
  deadline_at?: string | null;
}

/** 平台 claim 回包：adapter 的生成输入。 */
export interface ClaimSpec {
  job_id: string;
  job_type: string;
  kind: string;
  model: string;
  model_name?: string | null;
  prompt: string;
  params: Record<string, unknown>;
  provider_args: Record<string, unknown>;
  assets: AssetRef[];
  limits: ClaimLimits;
}

export interface LocalJobState {
  job_id: string;
  status: string;
  stage?: string | null;
  progress: number;
  error?: string | null;
  cancel_requested: boolean;
  deadline_at?: string | null;
}

export interface ResultTicket {
  mode: "direct" | "relay";
  ticket_id?: string | null;
  upload_url: string;
  method: string;
  headers?: Record<string, string>;
  expires_in?: number | null;
  expires_at?: string | null;
  max_size_bytes: number;
}

export interface ProgressUpdate {
  stage?: string;
  progress?: number;
  detail?: string;
  upstream_task_id?: string;
}

export interface ErrorBody {
  error: { code: string; message: string };
}
