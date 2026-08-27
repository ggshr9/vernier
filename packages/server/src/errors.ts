export type CaliperErrorCode =
  | 'E_FILE_NOT_FOUND'
  | 'E_FILE_TOO_LARGE'
  | 'E_PARSE_FAILED'
  | 'E_UNSUPPORTED_FORMAT'
  | 'E_MODEL_NOT_FOUND'
  | 'E_FACE_NOT_FOUND'
  | 'E_SESSION_LOST'
  | 'E_INTERNAL'
  | 'E_SOLVER_MISSING'
  | 'E_MESH_FAILED'
  | 'E_SOLVE_FAILED'
  | 'E_STUDY_NOT_FOUND'
  | 'E_INVALID_STUDY'
  | 'E_MODEL_STALE'
  | 'E_DXF_PARSE'
  | 'E_DXF_ENCODING'
  | 'E_SIDECAR_MISSING'
  | 'E_VIEW_MATCH'
  | 'E_MODEL_MISMATCH'
  | 'E_UNSUPPORTED_GEOMETRY'
  | 'E_VIEWER_UNREACHABLE'
  | 'E_WORKER_TIMEOUT'
  | 'E_AUTH_REQUIRED'
  | 'E_AUTH_INVALID'
  | 'E_URL_EXPIRED'
  | 'E_IMPORT_FORBIDDEN';

export class CaliperError extends Error {
  constructor(
    public readonly code: CaliperErrorCode,
    message: string,
    public readonly suggestion: string,
  ) {
    super(message);
    this.name = 'CaliperError';
  }
  toJSON() {
    return { code: this.code, message: this.message, suggestion: this.suggestion };
  }
}
