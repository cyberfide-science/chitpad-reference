// The three ports of the witness logic (REQ-WIT-03), plus the clock and log line it needs. Types only.
// The pad port mirrors the pad manager API contract (pad-manager.md "API Contract") without HTTP.

/** A pad manager refusal. `status` is the HTTP status it answered, or 0 when it could not be reached. */
export interface PadFailure {
  ok: false;
  status: number;
  /** A code of REQ-PAD-05, or `PADMGR_UNAVAILABLE` for an unreachable pad manager. */
  code: string;
  /** `{"rx_next": n, "notice_frame": "<base64>" | null}` for STALE_COUNTER; `{"alarm_frame": "<base64>" | null}` for CLONE_DETECTED; else free-form. */
  detail: unknown;
}

export interface PadReceived {
  ok: true;
  type: number;
  counter: number;
  sealed: boolean;
  /** Slices skipped before this frame (X-Chitpad-Gap). */
  gap: number;
  body: Uint8Array;
}

export interface PadSent {
  ok: true;
  frame: Uint8Array;
  counter: number;
}

export interface PadPort {
  /** POST /v1/links/{id}/send?type=&sealed= */
  send(linkId: string, type: number, sealed: boolean, body: Uint8Array): Promise<PadSent | PadFailure>;
  /** POST /v1/links/{id}/receive */
  receive(linkId: string, frame: Uint8Array): Promise<PadReceived | PadFailure>;
}

/** Durable get and put by key. A `put` returns only when the value is durable. Keys are `/`-separated segments. */
export interface RecordStore {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, value: Uint8Array): Promise<void>;
}

/** Link id to person, and person to the person's current link id. */
export interface EnrollmentTable {
  personOf(linkId: string): Promise<string | null>;
  linkOf(person: string): Promise<string | null>;
}

export interface WitnessPorts {
  /** This witness's id, as echoed in answers. */
  witness: string;
  pad: PadPort;
  records: RecordStore;
  enrollment: EnrollmentTable;
  /** Informational wall-clock time, ISO 8601. Never used for a decision. */
  now(): string;
  /** One JSON line for the operator (gap events). */
  log(line: string): void;
}
