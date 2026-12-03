// Copied from BrandonMJohnson/codex-client
// https://github.com/BrandonMJohnson/codex-client/blob/9bbdd711d03d24ae54e1bd1b4833e0c029edec37/src/rpc/messages.ts
// Copyright (c) 2026 BrandonMJohnson. MIT License, see ./LICENSE. Unmodified unless noted below.

import type { JsonValue } from "../transport/transport.js";

export type RpcId = number | string;

export interface RpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: JsonValue;
}

export interface RpcRequestMessage {
  readonly id: RpcId;
  readonly method: string;
  readonly params?: JsonValue;
}

export interface RpcNotificationMessage {
  readonly method: string;
  readonly params?: JsonValue;
}

export interface RpcSuccessResponseMessage {
  readonly id: RpcId;
  readonly result: JsonValue;
}

export interface RpcErrorResponseMessage {
  readonly id: RpcId;
  readonly error: RpcErrorObject;
}

export type RpcResponseMessage =
  | RpcSuccessResponseMessage
  | RpcErrorResponseMessage;

export type RpcMessage =
  | RpcRequestMessage
  | RpcNotificationMessage
  | RpcResponseMessage;
