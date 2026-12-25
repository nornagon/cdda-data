// @ts-check
import AdmZip from "adm-zip";
import minimatch from "minimatch";
import po2json from "po2json";
import zlib from "zlib";
import path from "path";

import { toPinyin } from "./pinyin.mjs";

const maxReleasesPerRun = 4;

function breakJSONIntoSingleObjects(str) {
  const objs = [];
  let depth = 0;
  let line = 1;
  let start = -1;
  let startLine = -1;
  let inString = false;
  let inStringEscSequence = false;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (inString) {
      if (inStringEscSequence) {
        inStringEscSequence = false;
      } else {
        if (c === "\\") inStringEscSequence = true;
        else if (c === '"') inString = false;
      }
    } else {
      if (c === "{") {
        if (depth === 0) {
          start = i;
          startLine = line;
        }
        depth++;
      } else if (c === "}") {
        depth--;
        if (depth === 0) {
          objs.push({
            obj: JSON.parse(str.slice(start, i + 1)),
            start: startLine,
            end: line,
          });
        }
      } else if (c === '"') {
        inString = true;
      } else if (c === "\n") {
        line++;
      }
    }
  }
  return objs;
}

// copied from gettext.js/bin/po2json
function postprocessPoJson(jsonData) {
  const json = {};
  for (const key in jsonData) {
    // Special headers handling, we do not need everything
    if ("" === key) {
      json[""] = {
        language: jsonData[""]["language"],
        "plural-forms": jsonData[""]["plural-forms"],
      };

      continue;
    }

    // Do not dump untranslated keys, they already are in the templates!
    if ("" !== jsonData[key][1])
      json[key] =
        2 === jsonData[key].length ? jsonData[key][1] : jsonData[key].slice(1);
  }
  return json;
}

const forbiddenTags = [
  "cdda-experimental-2021-07-09-1837", // this release had broken json
  "cdda-experimental-2021-07-09-1719",
];

/** @param {string | Buffer} zip */
function glob(zip) {
  const z = new AdmZip(zip)
  /** @param {string} pattern */
  function* glob(pattern) {
      for (const f of z.getEntries()) {
          if (f.isDirectory) continue
          if (minimatch(f.entryName, pattern)) {
              yield {
                  name: f.entryName.replaceAll("\\", "/").split("/").slice(1).join("/"),
                  data: () => f.getData().toString("utf8"),
              }
          }
      }
  }
  return glob
}

/** @param {string} tagName */
function needsTranslationBackfill(tagName) {
  return tagName === "0.I" || tagName.startsWith("cdda-0.I-");
}

/**
 * @typedef {{
 *   rest: import("octokit").Octokit["rest"],
 *   request: import("octokit").Octokit["request"]
 * }} GithubClient
 */

/**
 * @typedef {{
 *   github: GithubClient,
 *   context: { repo: { owner: string, repo: string } },
 *   dryRun?: boolean
 * }} RunArguments
 */

/** @param {RunArguments} RunArguments */
export default async function run({ github, context, dryRun = false }) {
  if (dryRun) {
    console.log("(DRY RUN) No changes will be made to the repository.");
  }
  const dataBranch = "main";

  console.log("Fetching release list...");

  const { data: releases } = await github.rest.repos.listReleases({
    owner: "CleverRaven",
    repo: "Cataclysm-DDA",
  });

  const latestRelease = releases.find((r) =>
    r.tag_name.startsWith("cdda-experimental-"),
  )?.tag_name;

  console.log(`Latest experimental: ${latestRelease}`);

  const blobs = [];
  /** @type {'100644'} */
  const mode = "100644";
  /** @type {'blob'} */
  const type = "blob";

  /**
   * @param {string | Buffer} content
   */
  async function uploadBlob(content) {
    if (dryRun) return { data: { sha: "dry-run-sha" } };
    return typeof content === "string"
      ? await retry(() =>
          github.rest.git.createBlob({
            ...context.repo,
            content,
            encoding: "utf-8",
          }),
        )
      : await retry(() =>
          github.rest.git.createBlob({
            ...context.repo,
            content: content.toString("base64"),
            encoding: "base64",
          }),
        );
  }

  /**
   * Upload a blob to GitHub and save it in our blob list for later tree creation.
   * @param {string} path
   * @param {string | Buffer} content
   */
  async function createBlob(path, content) {
    console.log(`Creating blob at ${path}...`);
    const blob = await uploadBlob(content);
    blobs.push({
      path,
      mode,
      type,
      sha: blob.data.sha,
    });
    return blob;
  }
  /**
   * @param {string} path
   */
  async function fetchRawFile(path) {
    const { data } = await github.request(
      "GET /repos/{owner}/{repo}/contents/{path}",
      {
        ...context.repo,
        path,
        ref: baseCommit.sha,
        headers: {
          accept: "application/vnd.github.raw",
        },
      }
    );
    return data;
  }

  /**
   * Keep stable releases, plus only recent experimental/prerelease builds.
   * @param {{ build_number: string, prerelease: boolean, created_at: string, langs: string[] }[]} builds
   */
  function filterImportantBuilds(builds) {
    const cutoff = new Date();
    cutoff.setUTCMonth(cutoff.getUTCMonth() - 3);
    return builds.filter((build) => {
      const isExperimental = build.build_number.startsWith("cdda-experimental-");
      const isStableRelease = !isExperimental && !build.prerelease;
      if (isStableRelease) return true;
      const createdAt = new Date(build.created_at);
      if (Number.isNaN(createdAt.valueOf())) return false;
      return createdAt >= cutoff;
    });
  }
  /**
   * Copy an already-created blob to a new path.
   * @param {string} fromPath
   * @param {string} toPath
   */
  async function copyBlob(fromPath, toPath) {
    const existingBlob = blobs.find((b) => b.path === fromPath);
    if (!existingBlob) {
      throw new Error(`Blob not found: ${fromPath}`);
    }
    blobs.push({
      path: toPath,
      mode,
      type,
      sha: existingBlob.sha,
    });
  }

  console.log("Collecting info from existing builds...");
  const { data: baseCommit } = await github.rest.repos.getCommit({
    ...context.repo,
    ref: dataBranch,
  });

  const existingAllBuildsJson = await fetchRawFile("all-builds.json");
  const existingAllBuilds = JSON.parse(existingAllBuildsJson);
  const existingImportantBuildsJson = await fetchRawFile("builds.json");

  const newBuilds = [];

  const missingReleases = releases.filter(
    (r) => !existingAllBuilds.some((b) => b.build_number === r.tag_name),
  );

  const backfillBuilds = existingAllBuilds
    .filter(
      (b) =>
        needsTranslationBackfill(b.build_number) &&
        (b.langs?.length ?? 0) === 0,
    )
    .sort((a, b) => {
      if (a.build_number === "0.I") return -1;
      if (b.build_number === "0.I") return 1;
      return b.created_at.localeCompare(a.created_at);
    });

  const releaseQueue = missingReleases.slice(0, maxReleasesPerRun).map(
    (release) => ({ release, backfill: false }),
  );

  for (const build of backfillBuilds.slice(
    0,
    Math.max(0, maxReleasesPerRun - releaseQueue.length),
  )) {
    const { data: release } = await github.rest.repos.getReleaseByTag({
      owner: "CleverRaven",
      repo: "Cataclysm-DDA",
      tag: build.build_number,
    });
    releaseQueue.push({ release, backfill: true });
  }

  const translationArtifacts = await github.rest.actions.listArtifactsForRepo({
    owner: "CleverRaven",
    repo: "Cataclysm-DDA",
    name: "translations",
    per_page: 100,
  });

  const backfilledBuilds = new Map();

  // Process at most maxReleasesPerRun releases/backfills per run.
  for (const { release, backfill } of releaseQueue) {
    const { tag_name } = release;
    const pathBase = `data/${tag_name}`;
    console.group(`${backfill ? "Backfilling" : "Processing"} ${tag_name}...`);
    if (forbiddenTags.includes(tag_name)) {
      console.log(`Skipping ${tag_name} because it's on the forbidden list.`);
      continue;
    }

    console.log(`Fetching source...`);

    const { data: zip } = await github.rest.repos.downloadZipballArchive({
      owner: "CleverRaven",
      repo: "Cataclysm-DDA",
      ref: tag_name,
    });

    // @ts-ignore
    const zBuf = Buffer.from(zip)
    const globFn = glob(zBuf);

    let data;
    let dataMods;
    if (backfill) {
      console.log("Using existing all.json data for translation backfill...");
      const allJson = JSON.parse(await fetchRawFile(`${pathBase}/all.json`));
      data = allJson.data;
    } else {
      console.group("Collating base JSON...");
      data = [];
      for (const f of globFn("*/data/json/**/*.json")) {
        const filename = f.name;
        const objs = breakJSONIntoSingleObjects(f.data())
        for (const { obj, start, end } of objs) {
            obj.__filename = filename + `#L${start}-L${end}`;
            data.push(obj);
        }
      }
      console.log(`Found ${data.length} objects.`);
      console.groupEnd();


      console.group("Collating mods JSON...");
      /** @type {Record<string, { info: any, data: any[] }>} */
      dataMods = {};
      for (const i of globFn("*/data/mods/*/modinfo.json")) {
        const modname = i.name.split("/")[2];
        const modInfo = JSON.parse(i.data()).find(i => i.type === "MOD_INFO");
        if (!modInfo || modInfo.obsolete) {
          continue;
        }
        const modId = modInfo.id;
        dataMods[modId] = { info: modInfo, data: [] };
        for (const f of globFn(`*/data/mods/${modname}/**/*.json`)) {
          const filename = f.name;
          const objs = breakJSONIntoSingleObjects(f.data());
          for (const { obj, start, end } of objs) {
            if (obj.type === "MOD_INFO") continue;
            obj.__filename = filename + `#L${start}-L${end}`;
            dataMods[modId].data.push(obj);
          }
        }
      }
      console.log(`Found ${Object.values(dataMods).reduce((acc, m) => acc + m.data.length, 0)} objects in ${Object.keys(dataMods).length} mods.`);
      console.groupEnd();

      const allJson = JSON.stringify({
        build_number: tag_name,
        release,
        data,
        mods: Object.fromEntries(Object.entries(dataMods).map(([name, mod]) => [name, mod.info])),
      });

      const allModsJson = JSON.stringify(dataMods);

      await createBlob(`${pathBase}/all.json`, allJson);
      await createBlob(`${pathBase}/all_mods.json`, allModsJson);

      // We upload a gzipped version of latest for boring GoogleBot reasons
      // TODO: these should go in a separate branch to reduce the total size of the main branch
      if (tag_name === latestRelease) {
        await createBlob("data/latest.gz/all.json", zlib.gzipSync(allJson));
        await createBlob("data/latest.gz/all_mods.json", zlib.gzipSync(allModsJson));
      }
    }

    console.group("Downloading translations...");

    const relevantTranslationArtifact = translationArtifacts.data.artifacts.find(a => a.workflow_run?.head_sha === release.target_commitish)

    let langs = []
    /**
     * @param {(pattern: string) => Iterable<{ name: string, data: () => string }>} globFn
     * @param {string} pattern
     */
    const compileLangJson = async (globFn, pattern) => Promise.all(
      [...globFn(pattern)].map(async (f) => {
        const lang = path.basename(f.name, ".po");
        const json = postprocessPoJson(
          po2json.parse(f.data()),
        );
        const jsonStr = JSON.stringify(json);
        await createBlob(`${pathBase}/lang/${lang}.json`, jsonStr);
        if (tag_name === latestRelease)
          await createBlob(
            `data/latest.gz/lang/${lang}.json`,
            zlib.gzipSync(jsonStr),
          );

        // To support searching Chinese translations by pinyin
        if (lang.startsWith("zh_")) {
          const pinyin = toPinyin(data, json);
          const pinyinStr = JSON.stringify(pinyin);
          await createBlob(`${pathBase}/lang/${lang}_pinyin.json`, pinyinStr);
          if (tag_name === latestRelease)
            await createBlob(
              `data/latest.gz/lang/${lang}_pinyin.json`,
              zlib.gzipSync(pinyinStr),
            );
        }
        return lang;
      }),
    );

    if (relevantTranslationArtifact) {
      console.log("Found translations artifact")

      const { data: zip } = await github.rest.actions.downloadArtifact({
        owner: "CleverRaven",
        repo: "Cataclysm-DDA",
        artifact_id: relevantTranslationArtifact.id,
        archive_format: "zip"
      });
      // @ts-expect-error
      const zBuf = Buffer.from(zip)
      langs = await compileLangJson(glob(zBuf), "lang/po/*.po");
      console.log(`Found ${Object.keys(langs).length} languages.`);
    }

    if (langs.length === 0) {
      console.log(
        `No usable translation artifact found for ${release.target_commitish}; falling back to source zip PO files.`,
      );
      langs = await compileLangJson(globFn, "*/lang/po/*.po");
      console.log(`Found ${Object.keys(langs).length} languages in source zip.`);
    }

    console.groupEnd();

    console.group("Downloading tilesets...");
    const tilesetAsset = release.assets.find((a) => /^cdda-tilesets-.*\.zip$/.test(a.name));
    if (tilesetAsset) {
      console.log("Found tileset asset in release")
      const response = await fetch(tilesetAsset.browser_download_url);
      if (!response.ok) {
        throw new Error(`Tileset asset download failed: ${response.status}: ${response.statusText}`)
      }
      // @ts-expect-error
      const z = new AdmZip(Buffer.from(await response.arrayBuffer()));
      for (const entry of z.getEntries()) {
        if (!entry.isDirectory) {
          await createBlob(`${pathBase}/gfx/${entry.entryName}`, entry.getData());
        }
      }
    } else {
      console.log("No tileset found for release")
    }
    console.groupEnd();

    if (backfill) {
      backfilledBuilds.set(tag_name, langs);
    } else {
      newBuilds.push({
        build_number: tag_name,
        prerelease: release.prerelease,
        created_at: release.created_at,
        langs,
      });
    }
    console.groupEnd();
  }

  const allBuilds = existingAllBuilds
    .map((build) =>
      backfilledBuilds.has(build.build_number)
        ? { ...build, langs: backfilledBuilds.get(build.build_number) }
        : build,
    )
    .concat(newBuilds);
  allBuilds.sort((a, b) => b.created_at.localeCompare(a.created_at));
  const importantBuilds = filterImportantBuilds(allBuilds);

  const allBuildsJson = JSON.stringify(allBuilds);
  const importantBuildsJson = JSON.stringify(importantBuilds);
  if (
    newBuilds.length === 0 &&
    allBuildsJson === existingAllBuildsJson &&
    importantBuildsJson === existingImportantBuildsJson
  ) {
    console.log("No new builds and build indexes are unchanged. We're done here.");
    return;
  }

  console.log(`Writing ${allBuilds.length} builds to all-builds.json...`);
  await createBlob("all-builds.json", allBuildsJson);
  console.log(`Writing ${importantBuilds.length} important builds to builds.json...`);
  await createBlob("builds.json", importantBuildsJson);

  const latestBuild = newBuilds.find((b) => b.build_number === latestRelease);
  if (latestBuild) {
    console.log(`Copying ${latestRelease} to latest...`);
    copyBlob(
      `data/${latestBuild.build_number}/all.json`,
      "data/latest/all.json",
    );
    copyBlob(
      `data/${latestBuild.build_number}/all_mods.json`,
      "data/latest/all_mods.json",
    );
    for (const lang of latestBuild.langs) {
      copyBlob(
        `data/${latestBuild.build_number}/lang/${lang}.json`,
        `data/latest/lang/${lang}.json`,
      );
      if (lang.startsWith("zh_")) {
        copyBlob(
          `data/${latestBuild.build_number}/lang/${lang}_pinyin.json`,
          `data/latest/lang/${lang}_pinyin.json`,
        );
      }
    }
  } else {
    console.log(
      `Latest release (${latestRelease}) not in updated builds, skipping copy to latest.`,
    );
  }

  if (dryRun) {
    console.log("(DRY RUN) skipping commit and push.");
    return;
  }

  console.log("Creating tree...");
  const { data: baseTree } = await github.rest.git.getTree({
    ...context.repo,
    tree_sha: baseCommit.commit.tree.sha,
  });

  const { data: tree } = await retry(() =>
    github.rest.git.createTree({
      ...context.repo,
      tree: blobs,
      base_tree: baseTree.sha,
    }),
  );

  console.log("Creating commit...");
  const commitMessage =
    newBuilds.length > 0
      ? `Update data for ${allBuilds[0].build_number}`
      : backfilledBuilds.size > 0
      ? `Backfill translations for ${[...backfilledBuilds.keys()].join(", ")}`
      : "Refresh build indexes";
  const { data: commit } = await github.rest.git.createCommit({
    ...context.repo,
    message: commitMessage,
    tree: tree.sha,
    author: {
      name: "HHG2C Update Bot",
      email: "hhg2c@users.noreply.github.com",
    },
  });

  console.log(`Updating ref ${dataBranch}...`);
  await github.rest.git.updateRef({
    ...context.repo,
    ref: `heads/${dataBranch}`,
    sha: commit.sha,
    force: true,
  });
}

async function retry(fn, retries = 10) {
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i === retries - 1) throw e;
      const message = e instanceof Error ? e.message : String(e);
      console.error("Error", message, "- retrying...");
      // Wait an increasing amount of time between retries
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
}
