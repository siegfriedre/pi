export const RADIUS_PROVIDER_ID = "radius";
export const ENV_RADIUS_GATEWAY = "PI_RADIUS_GATEWAY";

/** Daas disables the hosted Radius gateway. */
export function getRadiusGatewayUrl(): string {
	throw new Error("Radius gateway is disabled in Daas.");
}
