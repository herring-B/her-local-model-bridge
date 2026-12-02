/** 运行时常量与默认值。 */

export const DEFAULT_PORT = 17890;
export const PORT_ATTEMPTS = 10;
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
export const PAIRING_CODE_LENGTH = 8;
/** 连续输错达到该次数后自动换码，降低被网页暴力枚举的风险。 */
export const PAIRING_MAX_ATTEMPTS = 10;
export const JOB_POLL_INTERVAL_MS = 4000;
export const RESULT_MAX_BYTES = 1024 * 1024 * 1024;
export const MAX_JSON_BODY_BYTES = 1024 * 1024;
export const LOG_RING_SIZE = 300;

/** 协议要求 code 形如 local:<adapter>:<model>。 */
export const LOCAL_MODEL_PREFIX = "local:";
