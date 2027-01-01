using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Windows.Forms;

public sealed class Migration : Form
{
    readonly TextBox profile = new TextBox();
    readonly CheckBox extras = new CheckBox();
    readonly Label status = new Label();
    readonly string source = AppDomain.CurrentDomain.BaseDirectory;
    readonly string app = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Programs", "QQ-9.9.36-53644");

    public static string Verify(string source, string file, string digest)
    {
        string full = Path.Combine(source, file);
        using (var hash = SHA256.Create())
        using (var input = File.OpenRead(full))
            if (BitConverter.ToString(hash.ComputeHash(input)).Replace("-", "").ToLowerInvariant() != digest)
                throw new IOException(file + " 校验失败，请重新解压原始迁移包。");
        return full;
    }

    static void NormalDirectory(string dir)
    {
        if (File.Exists(dir) || (Directory.Exists(dir) && (File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0))
            throw new IOException("目标不是普通文件夹，请换一个目录。\n" + dir);
    }

    static void RequireEmpty(string path)
    {
        NormalDirectory(path);
        if (Directory.Exists(path) && Directory.EnumerateFileSystemEntries(path).Any())
            throw new IOException("已有文件，未覆盖。已有环境请使用下方的导入插件。\n" + path);
    }

    // Stage beside the destination so each final move stays on one volume.
    static void Publish(string stage, string target, Stack<Action> undo)
    {
        RequireEmpty(target);
        if (!Directory.Exists(target)) {
            Directory.Move(stage, target);
            undo.Push(() => Directory.Move(target, stage));
            return;
        }
        foreach (string item in Directory.GetFileSystemEntries(stage)) {
            string dest = Path.Combine(target, Path.GetFileName(item));
            if (Directory.Exists(item)) {
                Directory.Move(item, dest);
                undo.Push(() => Directory.Move(dest, item));
            } else {
                File.Move(item, dest);
                undo.Push(() => File.Move(dest, item));
            }
        }
    }

    public static void Prepare(string source, string app, string profile, bool extras)
    {
        if (!Package.Client.EndsWith(".zip") || !Environment.Is64BitOperatingSystem)
            throw new IOException("需要 Windows x64 同版本迁移包。");
        if (!Path.IsPathRooted(profile) || !Path.IsPathRooted(app))
            throw new IOException("请填写完整路径。");
        profile = Path.GetFullPath(profile).TrimEnd('\\');
        app = Path.GetFullPath(app).TrimEnd('\\');
        if (profile.Length < 4 || app.Length < 4 || Path.GetFileName(profile).Equals("plugins", StringComparison.OrdinalIgnoreCase)
            || (profile + "\\").StartsWith(app + "\\", StringComparison.OrdinalIgnoreCase)
            || (app + "\\").StartsWith(profile + "\\", StringComparison.OrdinalIgnoreCase))
            throw new IOException("程序目录与配置目录须独立，配置目录应为 plugins 的上一级。");
        RequireEmpty(app);
        RequireEmpty(profile);
        string client = Verify(source, Package.Client, Package.ClientHash);
        string loader = Verify(source, Package.Loader, Package.LoaderHash);
        Verify(source, Package.Plugins, Package.PluginsHash);
        string suffix = ".new-" + Guid.NewGuid().ToString("N").Substring(0, 10);
        string stagedApp = app + suffix, stagedProfile = profile + suffix;
        var undo = new Stack<Action>();
        try {
            ZipFile.ExtractToDirectory(client, stagedApp);
            string exe = Path.Combine(stagedApp, "QQ.exe");
            if (!FileVersionInfo.GetVersionInfo(exe).ProductVersion.StartsWith("9.9.36.53644-"))
                throw new IOException("QQ 版本不匹配。");
            ZipFile.ExtractToDirectory(loader, stagedProfile);
            // LiteLoader uses its own root as profile when no profile override is configured.
            string config = Path.Combine(stagedProfile, "data", "LiteLoader");
            Directory.CreateDirectory(config);
            File.Copy(Path.Combine(stagedProfile, "src/common/static/config.json"), Path.Combine(config, "config.json"));
            Transfer(source, stagedProfile, extras, false);
            foreach (string path in new[] { "src/main.js", "src/preload.js", "src/renderer.js", "package.json",
                "plugins/qq_voice/bin/ffmpeg.exe", "plugins/qq_voice/node_modules/silk-wasm/lib/silk.wasm" })
                if (!File.Exists(Path.Combine(stagedProfile, path))) throw new IOException("缺少组件 " + path);
            Publish(stagedApp, app, undo);
            Publish(stagedProfile, profile, undo);
        } catch {
            while (undo.Count > 0) undo.Pop()();
            throw;
        }
        foreach (string path in new[] { stagedApp, stagedProfile })
            if (Directory.Exists(path) && !Directory.EnumerateFileSystemEntries(path).Any()) Directory.Delete(path);
    }

    // Move whole plugin directories. Never merge old and new files, or touch the data folder.
    public static string Transfer(string source, string root, bool extras, bool restore)
    {
        if (String.IsNullOrWhiteSpace(root) || !Path.IsPathRooted(root))
            throw new IOException("请选择 LiteLoader 的配置根目录。");
        root = Path.GetFullPath(root);
        if (root.Equals(Path.GetPathRoot(root), StringComparison.OrdinalIgnoreCase) ||
            Path.GetFileName(root.TrimEnd('\\')).Equals("plugins", StringComparison.OrdinalIgnoreCase) ||
            File.Exists(Path.Combine(root, "QQ.exe")))
            throw new IOException("请选择 LiteLoader 的配置根目录，即 plugins 的上一级。");
        string plugins = Path.Combine(root, "plugins"), history = Path.Combine(root, "QQMigrationBackups");
        foreach (string dir in new[] { root, plugins, history }) NormalDirectory(dir);
        if (Directory.Exists(root) && !Directory.Exists(plugins) && !Directory.Exists(history)
            && !File.Exists(Path.Combine(root, "package.json")) && Directory.EnumerateFileSystemEntries(root).Any())
            throw new IOException("请选择已有 plugins 的配置目录，或专用空文件夹。");
        string backup, from, to;
        string[] names;
        if (restore) {
            backup = Directory.Exists(history) ? Directory.GetDirectories(history, "20*")
                .Where(d => File.Exists(Path.Combine(d, "installed.txt")) && !File.Exists(Path.Combine(d, "restored.txt")))
                .OrderByDescending(d => d).FirstOrDefault() : null;
            if (backup == null) throw new IOException("该目录没有可恢复的导入记录。");
            NormalDirectory(backup);
            names = File.ReadAllLines(Path.Combine(backup, "installed.txt"));
            if (names.Length == 0 || names.Distinct().Count() != names.Length || names.Except(Package.Names).Any())
                throw new IOException("备份清单无效。");
            from = Path.Combine(backup, "previous");
            to = Path.Combine(backup, "removed");
        } else {
            string zip = Verify(source, Package.Plugins, Package.PluginsHash);
            names = extras ? Package.Names : Package.Names.Take(3).ToArray();
            backup = Path.Combine(history, DateTime.UtcNow.ToString("yyyyMMdd-HHmmss-fffffff"));
            if (Directory.Exists(backup)) throw new IOException("备份目录已存在。");
            from = Path.Combine(backup, "incoming");
            to = Path.Combine(backup, "previous");
            Directory.CreateDirectory(backup);
            ZipFile.ExtractToDirectory(zip, from);
        }
        NormalDirectory(from);
        NormalDirectory(to);
        string original = Path.Combine(backup, "original.txt");
        if (restore && (!Directory.Exists(from) || !new HashSet<string>(File.ReadAllLines(original))
                .SetEquals(Directory.GetDirectories(from).Select(path => Path.GetFileName(path)))))
            throw new IOException("原插件备份不完整，已停止恢复。");
        Directory.CreateDirectory(plugins);
        Directory.CreateDirectory(to);
        foreach (string name in names) {
            string target = Path.Combine(plugins, name), incoming = Path.Combine(from, name);
            NormalDirectory(target);
            NormalDirectory(incoming);
            if (Directory.Exists(target) && !File.Exists(Path.Combine(target, "manifest.json")))
                throw new IOException("同名目录并非可识别的插件，已停止。\n" + target);
            if ((!restore || Directory.Exists(incoming)) && !File.Exists(Path.Combine(incoming, "manifest.json")))
                throw new IOException("缺少插件清单 " + name);
        }
        var undo = new Stack<Action>();
        try {
            foreach (string name in names) {
                string target = Path.Combine(plugins, name), incoming = Path.Combine(from, name), old = Path.Combine(to, name);
                if (Directory.Exists(target)) {
                    Directory.Move(target, old);
                    undo.Push(() => Directory.Move(old, target));
                }
                if (Directory.Exists(incoming)) {
                    Directory.Move(incoming, target);
                    undo.Push(() => Directory.Move(target, incoming));
                }
            }
            if (!restore) File.WriteAllLines(original, Directory.GetDirectories(to).Select(path => Path.GetFileName(path)));
            File.WriteAllLines(Path.Combine(backup, restore ? "restored.txt" : "installed.txt"), names);
        } catch {
            while (undo.Count > 0) undo.Pop()();
            throw;
        }
        return backup;
    }

    void ButtonAt(string text, int x, int y, int width, Action action)
    {
        var button = new Button { Text = text, Bounds = new Rectangle(x, y, width, 36) };
        button.Click += delegate {
            try {
                UseWaitCursor = true;
                action();
            } catch (Exception error) {
                MessageBox.Show(this, error.Message, "操作未完成", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            } finally { UseWaitCursor = false; }
        };
        Controls.Add(button);
    }

    void LabelAt(string text, int y, int height)
    {
        Controls.Add(new Label { Text = text, Bounds = new Rectangle(22, y, 606, height) });
    }

    void Import(bool restore)
    {
        if (Process.GetProcessesByName("QQ").Length != 0) throw new IOException("请先从托盘完全退出 QQ。");
        string action = restore ? "恢复上次导入前的插件" : "导入 " + (extras.Checked ? 9 : 3) + " 个插件";
        if (MessageBox.Show(this, action + "？\n\n" + profile.Text + "\n\n同名插件会移至备份目录。聊天和插件数据保持原样。",
            "确认目录", MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.OK) return;
        string backup = Transfer(source, profile.Text, extras.Checked, restore);
        status.Text = (restore ? "插件已恢复。" : "插件文件已导入。请在已有 LiteLoader 的 QQ 设置中核对加载状态。") + "\n备份目录  " + backup;
    }

    async void Fresh()
    {
        if (Process.GetProcessesByName("QQ").Length != 0) {
            MessageBox.Show(this, "请先从托盘完全退出 QQ。");
            return;
        }
        string root = profile.Text;
        bool all = extras.Checked;
        if (MessageBox.Show(this, "部署 QQ 9.9.36.53644、LiteLoader 1.4.1 和 " + (all ? 9 : 3)
            + " 个插件？\n\n程序目录  " + app + "\n配置目录  " + root
            + "\n\n只准备独立文件，不修改 QQ 启动方式。QQ 不会自动加载插件。",
            "确认新电脑目录", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return;
        Enabled = false;
        UseWaitCursor = true;
        status.Text = "正在校验并解压文件，请保持窗口打开…";
        try {
            await System.Threading.Tasks.Task.Run(() => Prepare(source, app, root, all));
            status.Text = "已部署 QQ、LiteLoader 和插件文件。尚未接入 QQ，无法自动加载插件。\n程序目录  " + app;
        } catch (Exception error) {
            status.Text = "未完成部署。\n" + error.Message;
        } finally { Enabled = true; UseWaitCursor = false; }
    }

    Migration()
    {
        Text = "QQ 换机  ·  插件迁移工具";
        Font = new Font("Microsoft YaHei UI", 10);
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(650, 458);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        bool sameVersion = Package.Client.EndsWith(".zip");
        LabelAt(sameVersion ? "1    同版本换机    QQ 9.9.36.53644  /  LiteLoader 1.4.1" : "1    官方 QQ 客户端（可选）", 20, 26);
        LabelAt(sameVersion ? "部署客户端、框架和插件文件，保留 QQ 原启动方式。插件不会自动加载。"
            : "已有可用的 QQ 可跳过安装。官方客户端不会自动加载插件，工具不修改 QQ。", 48, 30);
        ButtonAt("检查安装包", 22, 83, 134, delegate {
            Verify(source, Package.Client, Package.ClientHash);
            Verify(source, Package.Loader, Package.LoaderHash);
            Verify(source, Package.Plugins, Package.PluginsHash);
            status.Text = "QQ、LiteLoader 和插件包的 SHA-256 校验均通过。";
        });
        if (sameVersion) {
            ButtonAt("新电脑一键部署", 166, 83, 160, Fresh);
            ButtonAt("打开 QQ 目录", 336, 83, 146, delegate {
                if (!File.Exists(Path.Combine(app, "QQ.exe"))) throw new IOException("尚未部署此版本的 QQ。");
                Process.Start(new ProcessStartInfo(app) { UseShellExecute = true });
            });
        } else ButtonAt("安装官方 QQ", 166, 83, 146, delegate {
            Process.Start(new ProcessStartInfo(Verify(source, Package.Client, Package.ClientHash)) { UseShellExecute = true });
        });
        LabelAt("2    配置目录    新电脑保留默认值，已有环境选 plugins 的上一级", 144, 25);
        profile.Text = Environment.GetEnvironmentVariable("LITELOADERQQNT_PROFILE")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "LiteLoaderQQNT");
        profile.Bounds = new Rectangle(22, 179, 492, 32);
        Controls.Add(profile);
        ButtonAt("选择目录", 524, 174, 103, delegate {
            using (var dialog = new FolderBrowserDialog { Description = "选择 LiteLoader 配置目录", SelectedPath = profile.Text })
                if (dialog.ShowDialog(this) == DialogResult.OK) profile.Text = dialog.SelectedPath;
        });
        LabelAt("默认导入群发助手、语音助手和 IPC 依赖。运行插件需要已接入的 LiteLoader。", 222, 28);
        extras.Text = "加装群分组、选择到这里、聊天窗口关闭按钮、二维码、插件列表和轻量工具箱";
        extras.Bounds = new Rectangle(22, 252, 606, 32);
        Controls.Add(extras);
        ButtonAt("导入插件", 22, 300, 134, delegate { Import(false); });
        ButtonAt("恢复上次", 166, 300, 146, delegate { Import(true); });
        status.Text = sameVersion ? "新电脑请用上方一键部署。已有 LiteLoader 环境可单独导入或恢复插件。"
            : "请先完全退出 QQ。导入过程不会登录账号或发送消息。";
        status.Bounds = new Rectangle(22, 357, 606, 90);
        Controls.Add(status);
    }

    [STAThread]
    static void Main()
    {
        Application.EnableVisualStyles();
        Application.Run(new Migration());
    }
}
