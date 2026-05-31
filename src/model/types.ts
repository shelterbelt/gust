export const SCHEMA_VERSION = 1;

export interface ModelMetadata {
  readonly trainingCorpusSize: number;
  readonly vocabSize: number;
  readonly labelCount: number;
  readonly evalMicroF1: number;
  readonly evalMacroF1: number;
  readonly precisionFloor: number;
  readonly featurizationVersion: number;
}

export interface SparseWeights {
  readonly indices: Int32Array;
  readonly values: Float64Array;
}

export interface Label {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly threshold: number;
  readonly intercept: number;
  readonly weights: SparseWeights;
}

export interface Model {
  readonly schemaVersion: number;
  readonly modelVersion: number;
  readonly createdAt: string;
  readonly metadata: ModelMetadata;
  readonly vocab: ReadonlyMap<string, number>;
  readonly idf: Float64Array;
  readonly labels: readonly Label[];
}
