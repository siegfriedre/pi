import type { BugReportBundle } from "./bug-report.ts";

interface UploadBugReportOptions {
	token?: string;
	signal?: AbortSignal;
	gatewayUrl?: string;
}

/** Daas disables uploading bug reports to external servers. */
export async function uploadBugReport(
	_bundle: BugReportBundle,
	_options: UploadBugReportOptions = {},
): Promise<{ id: string }> {
	throw new Error("Daas disables online bug report uploads. Export as Zip instead.");
}
