import { readFile } from "node:fs/promises";

import { SCHEMA_VERSION, type Label, type Model, type ModelMetadata } from "./types.js";

export async function loadModel(path: string): Promise<Model> {
  const raw = await readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Model artifact at ${path} is not valid JSON: ${(err as Error).message}`);
  }
  return parseModel(parsed, path);
}

function parseModel(input: unknown, path: string): Model {
  const obj = expectObject(input, "model", path);

  const schemaVersion = expectInt(obj.schemaVersion, "schemaVersion", path);
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `Model artifact at ${path} has schemaVersion ${schemaVersion}, ` +
        `but this build supports schemaVersion ${SCHEMA_VERSION}.`,
    );
  }

  const metadata = parseMetadata(obj.metadata, path);
  const vocabRecord = expectObject(obj.vocab, "vocab", path);
  const vocab = new Map<string, number>(
    Object.entries(vocabRecord).map(([k, v]) => [k, expectInt(v, `vocab[${k}]`, path)]),
  );
  if (vocab.size !== metadata.vocabSize) {
    throw new Error(
      `Model artifact at ${path}: vocab has ${vocab.size} entries but ` +
        `metadata.vocabSize is ${metadata.vocabSize}.`,
    );
  }

  const idfArray = expectNumberArray(obj.idf, "idf", path);
  if (idfArray.length !== metadata.vocabSize) {
    throw new Error(
      `Model artifact at ${path}: idf length ${idfArray.length} does not match ` +
        `metadata.vocabSize ${metadata.vocabSize}.`,
    );
  }
  const idf = Float64Array.from(idfArray);

  const labelsArray = expectArray(obj.labels, "labels", path);
  const labels: Label[] = labelsArray.map((entry, i) => parseLabel(entry, i, path));

  return {
    schemaVersion,
    modelVersion: expectInt(obj.modelVersion, "modelVersion", path),
    createdAt: expectString(obj.createdAt, "createdAt", path),
    metadata,
    vocab,
    idf,
    labels,
  };
}

function parseMetadata(input: unknown, path: string): ModelMetadata {
  const obj = expectObject(input, "metadata", path);
  return {
    trainingCorpusSize: expectInt(obj.trainingCorpusSize, "metadata.trainingCorpusSize", path),
    vocabSize: expectInt(obj.vocabSize, "metadata.vocabSize", path),
    labelCount: expectInt(obj.labelCount, "metadata.labelCount", path),
    evalMicroF1: expectNumber(obj.evalMicroF1, "metadata.evalMicroF1", path),
    evalMacroF1: expectNumber(obj.evalMacroF1, "metadata.evalMacroF1", path),
    precisionFloor: expectNumber(obj.precisionFloor, "metadata.precisionFloor", path),
    featurizationVersion: expectInt(
      obj.featurizationVersion,
      "metadata.featurizationVersion",
      path,
    ),
  };
}

function parseLabel(input: unknown, index: number, path: string): Label {
  const obj = expectObject(input, `labels[${index}]`, path);
  const id = expectString(obj.id, `labels[${index}].id`, path);
  const weightsObj = expectObject(obj.weights, `labels[${index}].weights`, path);
  const indicesArr = expectNumberArray(weightsObj.indices, `labels[${index}].weights.indices`, path);
  const valuesArr = expectNumberArray(weightsObj.values, `labels[${index}].weights.values`, path);
  if (indicesArr.length !== valuesArr.length) {
    throw new Error(
      `Model artifact at ${path}: labels[${index}] (${id}) weights ` +
        `have ${indicesArr.length} indices but ${valuesArr.length} values.`,
    );
  }
  return {
    id,
    name: expectString(obj.name, `labels[${index}].name`, path),
    enabled: expectBoolean(obj.enabled, `labels[${index}].enabled`, path),
    threshold: expectNumber(obj.threshold, `labels[${index}].threshold`, path),
    intercept: expectNumber(obj.intercept, `labels[${index}].intercept`, path),
    weights: {
      indices: Int32Array.from(indicesArr),
      values: Float64Array.from(valuesArr),
    },
  };
}

function expectObject(value: unknown, field: string, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Model artifact at ${path}: ${field} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function expectArray(value: unknown, field: string, path: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Model artifact at ${path}: ${field} must be an array.`);
  }
  return value;
}

function expectNumberArray(value: unknown, field: string, path: string): number[] {
  const arr = expectArray(value, field, path);
  arr.forEach((v, i) => {
    if (typeof v !== "number" || Number.isNaN(v)) {
      throw new Error(`Model artifact at ${path}: ${field}[${i}] must be a finite number.`);
    }
  });
  return arr as number[];
}

function expectString(value: unknown, field: string, path: string): string {
  if (typeof value !== "string") {
    throw new Error(`Model artifact at ${path}: ${field} must be a string.`);
  }
  return value;
}

function expectNumber(value: unknown, field: string, path: string): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`Model artifact at ${path}: ${field} must be a finite number.`);
  }
  return value;
}

function expectInt(value: unknown, field: string, path: string): number {
  const n = expectNumber(value, field, path);
  if (!Number.isInteger(n)) {
    throw new Error(`Model artifact at ${path}: ${field} must be an integer.`);
  }
  return n;
}

function expectBoolean(value: unknown, field: string, path: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`Model artifact at ${path}: ${field} must be a boolean.`);
  }
  return value;
}
