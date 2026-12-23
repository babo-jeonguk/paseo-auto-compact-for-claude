export declare const paseoPackages: Map<string, string>;
export declare function stableVersions(versions: Iterable<string>): string[];
export declare function stablePaseoVersions(): string[];
export declare const timelineRewind: string;
export declare const providerSwitching: string;
export declare function isExactStableVersion(version: string): boolean;
export declare const compareStableVersions: (left: string, right: string) => number;
export declare function requiredPaseoChecks(version: string): Set<string>;
