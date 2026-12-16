import { posix } from "node:path";
import { Project, ts, type FileSystemHost } from "ts-morph";

const projectConfigs = ["tsconfig.app.json", "tsconfig.lib.json", "tsconfig.json"];
const testConfigs = ["tsconfig.spec.json", "tsconfig.test.json", ...projectConfigs];

type ModuleConfig = {
  members: Set<string>;
  options: ts.CompilerOptions;
  cache: ts.ModuleResolutionCache;
};

/** Build a virtual TypeScript module-resolution host over an in-memory file system. */
export function createVirtualModuleHost(fileSystem: FileSystemHost): ts.ModuleResolutionHost {
  return {
    fileExists: (path) => fileSystem.fileExistsSync(path),
    readFile: (path) => fileSystem.fileExistsSync(path) ? fileSystem.readFileSync(path) : undefined,
    directoryExists: (path) => fileSystem.directoryExistsSync(path),
    getCurrentDirectory: () => "/",
  };
}

/** Use TypeScript's config parser and resolver against the collected files. */
export function createAliasResolver(fileSystem: FileSystemHost, configs: Map<string, string>) {
  for (const [path, contents] of configs) fileSystem.writeFileSync(`/${path}`, contents);

  const host = createVirtualModuleHost(fileSystem);
  const parsed = new Map<string, ModuleConfig | undefined>();

  function loadConfig(path: string): ModuleConfig | undefined {
    if (!configs.has(path.slice(1))) return undefined;
    if (!parsed.has(path)) {
      try {
        const project = new Project({
          fileSystem,
          tsConfigFilePath: path,
          skipFileDependencyResolution: true,
        });
        const options = {
          allowJs: true,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          ...project.getCompilerOptions(),
        };
        // The parser can retain malformed path values from the config.
        if (options.paths && Object.values(options.paths).some((targets) =>
          !Array.isArray(targets) || targets.some((target) => typeof target !== "string"))) {
          options.paths = undefined;
          options.baseUrl = undefined;
        }
        parsed.set(path, {
          members: new Set(project.getSourceFiles().map((file) => file.getFilePath())),
          options,
          cache: ts.createModuleResolutionCache("/", (name) => name, options),
        });
      } catch {
        parsed.set(path, undefined);
      }
    }
    return parsed.get(path);
  }

  function configFor(file: string, isTest: boolean): ModuleConfig | undefined {
    const candidates = isTest ? testConfigs : projectConfigs;
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
      for (const name of candidates) {
        const config = loadConfig(posix.join(dir, name));
        if (config?.members.has(file)) return config;
      }
      // Nx solution configs often list no files and still supply shared options.
      for (const name of ["tsconfig.json", "tsconfig.base.json"]) {
        const path = posix.join(dir, name);
        if (configs.has(path.slice(1))) return loadConfig(path);
      }
      if (dir === "/") return undefined;
    }
  }

  return (file: string, isTest: boolean) => {
    const config = configFor(file, isTest);
    return (specifier: string): string | undefined => {
      if (!config?.options.paths && !config?.options.baseUrl) return undefined;
      return ts.resolveModuleName(specifier, file, config.options, host, config.cache)
        .resolvedModule?.resolvedFileName.slice(1);
    };
  };
}
