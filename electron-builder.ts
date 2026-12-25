import {execFileSync} from "node:child_process";
import path from "node:path";
import type {Configuration} from "electron-builder";

const appId = "com.nohandsai.browser";
const productName = "NoHandsAI";
const executableName = "nohandsai";
const appxIdentityName = "NoHandsAI.Browser";

// Encrypted cookies need a key from the keychain, which macOS ties to the app's signature. Without a real one, every new build
// counts as a different app: macOS holds back the key until the user answers a prompt, and no website loads until then
const isSigned = process.platform !== "darwin" || process.env["CSC_LINK"] != null || process.env["CSC_NAME"] != null;

/**
 * @see - https://www.electron.build/configuration/configuration
 */
export default {
    appId: appId,
    asar: true,
    productName: productName,
    executableName: executableName,
    directories: {
        output: "release"
    },
    icon: "./build/icon.png",

    // remove this once you set up your own code signing for macOS
    async afterPack(context) {
        if (context.electronPlatformName === "darwin") {
            // check whether the app was already signed
            const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);

            // this is needed for the app to not appear as "damaged" on Apple Silicon Macs
            // https://github.com/electron-userland/electron-builder/issues/5850#issuecomment-1821648559
            execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], {stdio: "inherit"});
        }
    },
    files: [
        "dist",
        "dist-electron",
        // Everything the app uses is already bundled into those two folders
        "!node_modules"
    ],
    // Closes ways of running other code through the app's own binary
    electronFuses: {
        runAsNode: false,
        enableNodeOptionsEnvironmentVariable: false,
        enableNodeCliInspectArguments: false,
        enableCookieEncryption: isSigned,
        onlyLoadAppFromAsar: true,
        resetAdHocDarwinSignature: true
    },
    mac: {
        category: "public.app-category.productivity",
        extendInfo: {
            NSCameraUsageDescription: "Websites you allow can use the camera.",
            NSMicrophoneUsageDescription: "Websites you allow can use the microphone.",
            NSLocationUsageDescription: "Websites you allow can use your location.",
            NSLocalNetworkUsageDescription: "Connects to model servers and websites on your network."
        },
        target: [{
            target: "dmg",
            arch: [
                "arm64",
                "x64"
            ]
        }, {
            target: "zip",
            arch: [
                "arm64",
                "x64"
            ]
        }],

        artifactName: "${name}.macOS.${version}.${arch}.${ext}"
    },
    win: {
        target: [{
            target: "nsis",
            arch: [
                "x64",
                "arm64"
            ]
        }],

        artifactName: "${name}.Windows.${version}.${arch}.${ext}"
    },
    appx: {
        identityName: appxIdentityName,
        artifactName: "${name}.Windows.${version}.${arch}.${ext}"
    },
    nsis: {
        oneClick: true,
        perMachine: false,
        allowToChangeInstallationDirectory: false,
        deleteAppDataOnUninstall: true
    },
    linux: {
        target: [{
            target: "AppImage",
            arch: [
                "x64",
                "arm64"
            ]
        }, {
            target: "snap",
            arch: [
                "x64"
            ]
        }, {
            target: "deb",
            arch: [
                "x64",
                "arm64"
            ]
        }, {
            target: "tar.gz",
            arch: [
                "x64",
                "arm64"
            ]
        }],
        category: "Utility",

        artifactName: "${name}.Linux.${version}.${arch}.${ext}"
    }
} as Configuration;
