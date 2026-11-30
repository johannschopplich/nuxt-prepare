import type { NuxtConfig, NuxtConfigLayer, NuxtModule, RuntimeConfig } from '@nuxt/schema'
import type { NuxtPrepareResult } from './types'
import { addTemplate, defineNuxtModule, findPath, useLogger } from '@nuxt/kit'
import { defu } from 'defu'
import { createJiti } from 'jiti'
import { join } from 'pathe'
import { pascalCase } from 'scule'
import { name, version } from '../package.json'
import { assertExportableKeys, isObject, stripExtension, toArray, withoutScripts } from './utils'

const SCRIPT_EXTENSIONS = ['.js', '.mjs', '.ts']

// #region options
export interface PrepareScript {
  file: string
  runOnNuxtPrepare?: boolean
}

export interface ModuleOptions {
  /**
   * @remarks
   * You can omit the file extension. Supported extensions are: `.js`, `.mjs`, `.ts`.
   *
   * @default ['server.prepare']
   */
  scripts?: string | PrepareScript | (string | PrepareScript)[]

  /**
   * If `true`, the prepare scripts will be run in parallel.
   *
   * @default false
   */
  parallel?: boolean

  /**
   * Whether the scripts should be run on `nuxt prepare`.
   *
   * @remarks
   * If set to `false`, all scripts will be ignored when running `nuxt prepare`. If you want to
   * exclude specific scripts, use the object syntax for the `scripts` option and set the
   * `runOnNuxtPrepare` property individually for each script.
   *
   * @default true
   */
  runOnNuxtPrepare?: boolean
}
// #endregion options

interface ResolvedScriptMeta {
  name: string
  path: string
  runOnNuxtPrepare: boolean
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name,
    version,
    configKey: 'prepare',
    compatibility: {
      nuxt: '>=4.0.0',
    },
  },
  defaults: {
    parallel: false,
    runOnNuxtPrepare: true,
  },
  async setup(options, nuxt) {
    const moduleName = name
    const logger = useLogger(moduleName)

    let data: Record<string, unknown> = {}
    let scriptAppConfig: NonNullable<NuxtConfig['appConfig']> = {}

    // Lowest priority first: a later script overrides an earlier one, and the
    // app layer has to have the last word over the layers it extends.
    const layerScripts: { root: string; name: string; runOnNuxtPrepare: boolean }[] = []
    const appLayer = nuxt.options._layers[0]

    const declaredByLayer = await Promise.all(
      nuxt.options._layers.map(async (layer) => ({
        layer,
        declared: await declaredScripts(layer),
      })),
    )

    // Whatever `options.scripts` holds beyond the layers' own lists came from elsewhere, such as `installModule`.
    const extraScripts = withoutScripts(
      toArray(options.scripts ?? []),
      declaredByLayer.flatMap(({ declared }) => declared),
    )

    for (const { layer, declared } of declaredByLayer.reverse()) {
      let scripts = declared

      if (layer === appLayer) {
        scripts = [...extraScripts, ...declared]
        if (scripts.length === 0) scripts = ['server.prepare']
      }

      for (const entry of scripts) {
        const scriptName = stripExtension(
          typeof entry === 'string' ? entry : entry.file,
          SCRIPT_EXTENSIONS,
        )

        layerScripts.push({
          root: layer.config.rootDir,
          name: scriptName,
          runOnNuxtPrepare: typeof entry === 'string' ? true : (entry.runOnNuxtPrepare ?? true),
        })
      }
    }

    const resolvedEntries = await Promise.all(
      layerScripts.map(async (script) => {
        const path = await findPath(
          script.name,
          { extensions: SCRIPT_EXTENSIONS, cwd: script.root },
          'file',
        )

        if (!path) {
          // The default script is a convention, not a requirement, so its absence is not an error.
          if (script.name === 'server.prepare') return

          throw new Error(
            `Prepare script \`${script.name}{${SCRIPT_EXTENSIONS.join(',')}}\` not found. Create the file or remove it from the \`prepare.scripts\` module option.`,
          )
        }

        return {
          name: script.name,
          path,
          runOnNuxtPrepare: script.runOnNuxtPrepare,
        }
      }),
    )

    // A path listed by several layers keeps the last entry and the last
    // position, so the highest-priority layer decides both when the script runs
    // and whether `nuxt prepare` runs it.
    const scriptsByPath = new Map<string, ResolvedScriptMeta>()
    for (const entry of resolvedEntries) {
      if (entry) {
        scriptsByPath.delete(entry.path)
        scriptsByPath.set(entry.path, entry)
      }
    }
    const resolvedScripts = [...scriptsByPath.values()]

    nuxt.options.watch.push(...resolvedScripts.map((script) => script.path))

    // Scripts run in Node.js at build time, like `nuxt.config.ts`, so they share its tsconfig.
    nuxt.hooks.hook('prepare:types', ({ nodeTsConfig }) => {
      nodeTsConfig.include ||= []
      nodeTsConfig.include.push(...resolvedScripts.map((script) => script.path))
    })

    // Without the module cache, every run evaluates the scripts afresh, since a dev restart has to pick up their edits.
    const jiti = createJiti(import.meta.url, {
      moduleCache: false,
      fsCache: false,
    })

    const runScript = async ({
      name,
      path,
      runOnNuxtPrepare,
    }: ResolvedScriptMeta): Promise<NuxtPrepareResult | undefined> => {
      if (nuxt.options._prepare && !runOnNuxtPrepare) {
        logger.info(`Skipping prepare script \`${name}\``)
        return
      }

      logger.info(`Running prepare script \`${name}\``)

      const { default: exportedResult } = await jiti.import<{ default?: unknown }>(path)
      const awaitedResult = await exportedResult

      if (!isObject(awaitedResult)) {
        const exportedType =
          awaitedResult === null
            ? 'null'
            : Array.isArray(awaitedResult)
              ? 'array'
              : typeof awaitedResult
        throw new TypeError(
          `Prepare script \`${name}\` must export a result object as default, got ${exportedType}`,
        )
      }

      if (awaitedResult.data != null && !isObject(awaitedResult.data))
        throw new TypeError(`Prepare script \`${name}\` must return \`data\` as an object`)

      return awaitedResult
    }

    let hasRunScript = false

    // A script's result comes first, so it overrides what is already in place. Arrays are the
    // exception: those are concatenated whichever way around they are merged.
    const mergeResult = (result: NuxtPrepareResult | undefined) => {
      if (!result) return

      hasRunScript = true

      if (result.runtimeConfig) {
        nuxt.options.runtimeConfig = defu(
          result.runtimeConfig,
          nuxt.options.runtimeConfig,
        ) as RuntimeConfig
      }

      // Only into the generated app config: Nuxt merges `nuxt.options.appConfig` in as well, so a
      // copy there would add every array twice.
      if (result.appConfig) scriptAppConfig = defu(result.appConfig, scriptAppConfig)

      if (result.data) data = defu(result.data, data)
    }

    if (nuxt.options._prepare && !options.runOnNuxtPrepare) {
      logger.info('Skipping prepare scripts')
    } else if (options.parallel) {
      for (const result of await Promise.all(resolvedScripts.map(runScript))) mergeResult(result)
    } else {
      for (const script of resolvedScripts) mergeResult(await runScript(script))
    }

    assertExportableKeys(Object.keys(data))

    if (Object.keys(scriptAppConfig).length > 0) {
      // TypeScript, since Nuxt's `AppConfig` type imports each app config without its extension, which resolves no `.mjs`.
      const template = addTemplate({
        filename: `module/${moduleName}-app-config.ts`,
        write: true,
        getContents: () =>
          `
// Generated by ${moduleName}
export default ${JSON.stringify(scriptAppConfig, undefined, 2)}
`.trimStart(),
      })

      // The earliest entry in `app.configs` has the final say, so the script outranks every `app.config.ts`.
      nuxt.hooks.hook('app:resolve', (app) => {
        app.configs.unshift(template.dst)
      })
    }

    // Nuxt passes its aliases on to Nitro and to every generated tsconfig.
    nuxt.options.alias[`#${moduleName}`] = join(nuxt.options.buildDir, `module/${moduleName}`)

    addTemplate({
      filename: `module/${moduleName}.mjs`,
      write: true,
      getContents() {
        const dataEntries = Object.entries(data)

        if (!dataEntries.length) {
          return `
// Generated by ${moduleName}
export {}
`.trimStart()
        }

        return `
// Generated by ${moduleName}
${dataEntries
  .map(([key, value]) =>
    `
export const ${key} = ${JSON.stringify(value, undefined, 2)}
`.trim(),
  )
  .join('\n')}
`.trimStart()
      },
    })

    addTemplate({
      filename: `module/${moduleName}.d.ts`,
      getContents() {
        const dataEntries = Object.entries(data)

        if (!dataEntries.length) {
          return `
// Generated by ${moduleName}
export {}
`.trimStart()
        }

        // Read-only, since every request on the server shares one instance of the module. A
        // leading underscore keeps the helper apart from every alias `pascalCase` generates.
        return `
// Generated by ${moduleName}
type _DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: _DeepReadonly<T[K]> } : T

${dataEntries
  .map(([key, value]) =>
    `
export declare const ${key}: _DeepReadonly<${JSON.stringify(value, undefined, 2)}>
export type ${pascalCase(key)} = typeof ${key}
`.trim(),
  )
  .join('\n')}
`.trimStart()
      },
    })

    if (hasRunScript) logger.success('Prepare scripts completed')
  },
})

/**
 * Collects the scripts a layer declares, inline module options first, as Nuxt merges them.
 * Nuxt passes only one layer's inline options to `setup`, so each layer's are read from its own config.
 */
async function declaredScripts(layer: NuxtConfigLayer): Promise<(string | PrepareScript)[]> {
  const inlineScripts: (string | PrepareScript)[] = []

  for (const entry of layer.config.modules ?? []) {
    if (Array.isArray(entry) && (await isNuxtPrepare(entry[0])))
      inlineScripts.push(...toArray((entry[1] as ModuleOptions | undefined)?.scripts ?? []))
  }

  const config = layer.config.prepare
  return config ? [...inlineScripts, ...toArray(config.scripts ?? [])] : inlineScripts
}

async function isNuxtPrepare(module: string | NuxtModule | undefined): Promise<boolean> {
  if (typeof module === 'string') return module === name

  return (await module?.getMeta?.())?.name === name
}
