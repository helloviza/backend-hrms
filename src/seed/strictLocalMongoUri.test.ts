import { describe, it, expect } from "vitest";
import { strictLocalMongoUri } from "./strictLocalMongoUri.js";

describe("strictLocalMongoUri — the QC seed refuses anything not localhost / 127.0.0.1", () => {
  it.each([
    "mongodb://127.0.0.1:27017/webcheckin_qc",
    "mongodb://localhost:27027/x",
    "mongodb://LOCALHOST/x",
    "mongodb://u:p@127.0.0.1:27017/x?directConnection=true",
    "mongodb://127.0.0.1:27017,localhost:27018/x?replicaSet=rs0",
  ])("accepts %s", (u) => expect(strictLocalMongoUri(u)).toBe(true));

  it.each([
    "",
    "mongodb+srv://user:pw@main-prod-cluster.8ntwji.mongodb.net/Plumtrips_hrms",
    "mongodb://main-prod-cluster.8ntwji.mongodb.net:27017/x",
    "mongodb://127.0.0.1:27017,db.example.com:27017/x",
    "mongodb://[::1]:27017/x",
    "mongodb://0.0.0.0:27017/x",
    "mongodb://127.0.0.1.evil.com/x",
    "mongodb://localhost.example.com/x",
    "mongodb://u@evil.com:27017/127.0.0.1",
    "http://127.0.0.1:27017/x",
  ])("refuses %s", (u) => expect(strictLocalMongoUri(u)).toBe(false));
});
