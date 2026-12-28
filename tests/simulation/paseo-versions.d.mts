export declare const paseoPackages: Map<string, string>;
export declare function stableVersions(versions: Iterable<string>): string[];
export declare function stablePaseoVersions(): string[];
export declare const timelineRewind: 'timeline rewind';
export declare const providerSwitching: 'provider switching';
export declare const messageQueue: 'message queue';
export declare function isExactStableVersion(version: string): boolean;
export declare const compareStableVersions: (left: string, right: string) => number;
export declare function requiredPaseoChecks(version: string): ReadonlySet<typeof timelineRewind | typeof providerSwitching | typeof messageQueue>;
