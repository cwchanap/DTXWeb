// Encoding module re-exports.
// Separated from the main barrel so server-side consumers (dtx-api) can import
// text decoding helpers without pulling `svelte/store` and other browser/UI
// modules from `@dtx/common` — dtx-api does not declare svelte as a dependency.
export {
	decodeFileWithEncodingDetection,
	decodeFileWithSpecificEncoding,
	decodeArrayBufferWithBomDetection,
	decodeChartText,
	readChartText,
	encodeChartText
} from './chart/encoding-utils';
export {
	parseSetDef,
	parseSetDefDocumentLevels,
	listSetDefFileReferences,
	normalizeSetDefFileName,
	type ParsedSetDef,
	type SetDefFileReference,
	type SetDefLevel
} from './chart/setDef';
export { parseDtxFileReferences } from './chart/dtxReferences';
export { normalizeLevel } from './utils/level';
