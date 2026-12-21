import { test } from "node:test";
import assert from "node:assert/strict";
import { stunMappedAddress } from "./bloxrelay.js";

test("stunMappedAddress reads the XOR-MAPPED-ADDRESS of the matching answer", () => {
  const request = Buffer.from("000100002112a442" + "0102030405060708090a0b0c", "hex");
  const xored = [203, 0, 113, 7].map((b, i) => b ^ request[4 + i]);
  // A SOFTWARE attribute of 5 bytes (padded to 8) first, then XOR-MAPPED-ADDRESS.
  const attributes = Buffer.concat([
    Buffer.from([0x80, 0x22, 0, 5, 0x61, 0x62, 0x63, 0x64, 0x65, 0, 0, 0]),
    Buffer.from([0, 0x20, 0, 8, 0, 1, 0x12, 0x34, ...xored]),
  ]);
  const header = Buffer.concat([Buffer.from([1, 1, 0, attributes.length]), request.subarray(4, 20)]);
  assert.equal(stunMappedAddress(Buffer.concat([header, attributes]), request), "203.0.113.7");

  const otherId = Buffer.from(request);
  otherId[19] ^= 1;
  assert.equal(stunMappedAddress(Buffer.concat([header, attributes]), otherId), null);
  assert.equal(stunMappedAddress(null, request), null);
  assert.equal(stunMappedAddress(Buffer.alloc(10), request), null);
});
