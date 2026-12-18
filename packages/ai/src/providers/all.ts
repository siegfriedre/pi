import { type CreateModelsOptions, createModels, type MutableModels, type Provider } from "../models.ts";
import type { AnyModel, Api, ClassifierApi, ClassifierModel, ImageApi, ImageModel, Model } from "../types.ts";

// Daas has no bundled cloud catalog. All models come from local models.json.
export type BuiltinProvider = string;

export function getBuiltinModel(_provider: string, _modelId: string): Model<Api> | undefined {
	return undefined;
}

export function getBuiltinImageModel(_provider: string, _modelId: string): ImageModel<ImageApi> | undefined {
	return undefined;
}

export function getBuiltinClassifierModel(
	_provider: string,
	_modelId: string,
): ClassifierModel<ClassifierApi> | undefined {
	return undefined;
}

export function getBuiltinProviders(): BuiltinProvider[] {
	return [];
}

export function getBuiltinModelDataGeneratedAt(): number | undefined {
	return undefined;
}

export function getBuiltinModels(_provider: string): Model<Api>[] {
	return [];
}

export function getBuiltinImageModels(_provider: string): ImageModel<ImageApi>[] {
	return [];
}

export function getBuiltinClassifierModels(_provider: string): ClassifierModel<ClassifierApi>[] {
	return [];
}

export function getAllBuiltinModels(_provider: string): AnyModel[] {
	return [];
}

export function builtinProviders(): Provider[] {
	return [];
}

export function builtinModels(options?: CreateModelsOptions): MutableModels {
	return createModels(options);
}
