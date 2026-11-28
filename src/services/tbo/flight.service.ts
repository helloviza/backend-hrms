import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface Airport {
  code: string;
  name: string;
  city: string;
  cityCode: string;
  country: string;
  countryCode: string;
  label: string;
}

const dataDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../data",
);

function loadCatalog<T>(filename: string): T {
  return JSON.parse(readFileSync(path.join(dataDirectory, filename), "utf8")) as T;
}

const airports = loadCatalog<Airport[]>("airports.json");
const airlines = loadCatalog<Record<string, string>>("airlines.json");

export function getAirports(): Airport[] {
  return airports;
}

export function getAirlines(): Record<string, string> {
  return airlines;
}
