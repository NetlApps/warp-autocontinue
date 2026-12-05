using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using Microsoft.Win32;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace WarpBotToggle
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            bool created;
            using (var mutex = new Mutex(true, "WARP.AutoContinue.Toggle", out created))
            {
                if (!created)
                {
                    MessageBox.Show(
                        "Приложение уже запущено.",
                        "WARP AutoContinue",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information);
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm());
            }
        }
    }

    public class MainForm : Form
    {
        private readonly string botDir;
        private readonly string lockFile;
        private readonly string statusFile;
        private readonly string stopFlag;
        private readonly string logFile;
        private readonly string learningFile;
        private readonly string nodeExe;
        private readonly string version;

        private Label statusDot;
        private Label statusText;
        private Label detailText;
        private ToolTip detailTip;
        private Button toggleButton;
        private ListView statsList;
        private Label statsSummary;
        private System.Windows.Forms.Timer timer;
        private bool busy;
        private bool running;
        private bool lastStopVpnOk;

        public MainForm()
        {
            botDir = FindBotDir();
            lockFile = Path.Combine(botDir, "bot.lock");
            statusFile = Path.Combine(botDir, "status.json");
            stopFlag = Path.Combine(botDir, "stop.flag");
            logFile = Path.Combine(botDir, "bot.log");
            learningFile = Path.Combine(botDir, "learning.json");
            nodeExe = FindNode(botDir);
            version = ReadVersion(botDir);

            Text = "WARP AutoContinue v" + version;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(420, 610);
            BackColor = Color.FromArgb(24, 24, 27);
            ForeColor = Color.White;
            Font = new Font("Segoe UI", 9F);
            try
            {
                Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                // default icon
            }

            var title = new Label();
            title.Text = "WARP AutoContinue";
            title.Font = new Font("Segoe UI", 14F, FontStyle.Bold);
            title.ForeColor = Color.White;
            title.AutoSize = true;
            title.Location = new Point(20, 16);
            Controls.Add(title);

            var versionLabel = new Label();
            versionLabel.Text = "v" + version;
            versionLabel.Font = new Font("Segoe UI", 9F);
            versionLabel.ForeColor = Color.FromArgb(161, 161, 170);
            versionLabel.AutoSize = true;
            versionLabel.Location = new Point(305, 24);
            Controls.Add(versionLabel);

            statusDot = new Label();
            statusDot.Text = "●";
            statusDot.Font = new Font("Segoe UI", 26F, FontStyle.Bold);
            statusDot.ForeColor = Color.FromArgb(239, 68, 68);
            statusDot.AutoSize = true;
            statusDot.Location = new Point(20, 53);
            Controls.Add(statusDot);

            statusText = new Label();
            statusText.Text = "Проверяю...";
            statusText.Font = new Font("Segoe UI", 13F, FontStyle.Bold);
            statusText.ForeColor = Color.White;
            statusText.AutoSize = true;
            statusText.Location = new Point(62, 58);
            Controls.Add(statusText);

            detailText = new Label();
            detailText.Text = "";
            detailText.Font = new Font("Segoe UI", 9F);
            detailText.ForeColor = Color.FromArgb(161, 161, 170);
            detailText.AutoSize = false;
            detailText.Location = new Point(64, 94);
            detailText.Size = new Size(330, 60);
            Controls.Add(detailText);

            detailTip = new ToolTip();
            detailTip.SetToolTip(detailText, "");

            toggleButton = new Button();
            toggleButton.Text = "Включить";
            toggleButton.Font = new Font("Segoe UI", 14F, FontStyle.Bold);
            toggleButton.FlatStyle = FlatStyle.Flat;
            toggleButton.FlatAppearance.BorderSize = 0;
            toggleButton.BackColor = Color.FromArgb(34, 197, 94);
            toggleButton.ForeColor = Color.White;
            toggleButton.Cursor = Cursors.Hand;
            toggleButton.Location = new Point(20, 164);
            toggleButton.Size = new Size(380, 58);
            toggleButton.Click += ToggleButtonClick;
            Controls.Add(toggleButton);

            var statsTitle = new Label();
            statsTitle.Text = "Лучшие пути и частота использования";
            statsTitle.Font = new Font("Segoe UI", 10F, FontStyle.Bold);
            statsTitle.ForeColor = Color.White;
            statsTitle.AutoSize = true;
            statsTitle.Location = new Point(20, 234);
            Controls.Add(statsTitle);

            statsList = new ListView();
            statsList.View = View.Details;
            statsList.HeaderStyle = ColumnHeaderStyle.Nonclickable;
            statsList.FullRowSelect = true;
            statsList.MultiSelect = false;
            statsList.HideSelection = false;
            statsList.GridLines = false;
            statsList.BorderStyle = BorderStyle.FixedSingle;
            statsList.ShowItemToolTips = true;
            statsList.BackColor = Color.FromArgb(32, 32, 36);
            statsList.ForeColor = Color.FromArgb(228, 228, 231);
            statsList.Font = new Font("Segoe UI", 9F);
            statsList.Location = new Point(20, 260);
            statsList.Size = new Size(380, 198);
            statsList.Columns.Add("Путь", 100);
            statsList.Columns.Add("Лучший", 130);
            statsList.Columns.Add("Чаще всего", 150);
            Controls.Add(statsList);

            statsSummary = new Label();
            statsSummary.Text = "";
            statsSummary.Font = new Font("Segoe UI", 9F);
            statsSummary.ForeColor = Color.FromArgb(161, 161, 170);
            statsSummary.AutoSize = false;
            statsSummary.Location = new Point(20, 464);
            statsSummary.Size = new Size(380, 48);
            Controls.Add(statsSummary);

            var learningLink = new LinkLabel();
            learningLink.Text = "Открыть learning.json";
            learningLink.LinkColor = Color.FromArgb(96, 165, 250);
            learningLink.ActiveLinkColor = Color.White;
            learningLink.AutoSize = true;
            learningLink.Location = new Point(20, 526);
            learningLink.LinkClicked += delegate
            {
                if (File.Exists(learningFile))
                {
                    Process.Start("notepad.exe", "\"" + learningFile + "\"");
                }
                else
                {
                    MessageBox.Show(
                        this,
                        "Статистика появится после первой ротации.",
                        "WARP AutoContinue");
                }
            };
            Controls.Add(learningLink);

            var logLink = new LinkLabel();
            logLink.Text = "Открыть лог";
            logLink.LinkColor = Color.FromArgb(96, 165, 250);
            logLink.ActiveLinkColor = Color.White;
            logLink.AutoSize = true;
            logLink.Location = new Point(210, 526);
            logLink.LinkClicked += delegate
            {
                if (File.Exists(logFile))
                {
                    Process.Start("notepad.exe", "\"" + logFile + "\"");
                }
                else
                {
                    MessageBox.Show(this, "Лог пока пуст.", "WARP AutoContinue");
                }
            };
            Controls.Add(logLink);

            var updateLink = new LinkLabel();
            updateLink.Text = "Проверить обновления";
            updateLink.LinkColor = Color.FromArgb(96, 165, 250);
            updateLink.ActiveLinkColor = Color.White;
            updateLink.AutoSize = true;
            updateLink.Location = new Point(20, 550);
            updateLink.LinkClicked += CheckUpdates;
            Controls.Add(updateLink);

            timer = new System.Windows.Forms.Timer();
            timer.Interval = 1000;
            timer.Tick += delegate { RefreshState(); };
            timer.Start();

            Shown += delegate { RefreshState(); };
        }

        private static string FindBotDir()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            string parentDir = Path.GetDirectoryName(baseDir);
            string localAppData = Environment.GetFolderPath(
                Environment.SpecialFolder.LocalApplicationData);
            string userProfile = Environment.GetFolderPath(
                Environment.SpecialFolder.UserProfile);
            var candidates = new List<string>();

            // install.json and the registry are written by install.ps1 and are
            // the reliable way to find the bot when the EXE is launched from a
            // desktop shortcut or from a different drive.
            string manifestDir = ReadManifestDir(Path.Combine(baseDir, "install.json"));
            if (!string.IsNullOrEmpty(manifestDir))
            {
                candidates.Add(Path.Combine(manifestDir, "bot.mjs"));
            }
            string registryDir = ReadRegistryString(
                @"HKCU\Software\WARPAutoContinue", "InstallDir");
            if (!string.IsNullOrEmpty(registryDir))
            {
                candidates.Add(Path.Combine(registryDir, "bot.mjs"));
            }

            candidates.Add(Path.Combine(baseDir, "bot.mjs"));
            if (!string.IsNullOrEmpty(parentDir))
            {
                candidates.Add(Path.Combine(parentDir, "bot.mjs"));
            }
            candidates.Add(Path.Combine(localAppData, "WARP AutoContinue", "bot.mjs"));
            candidates.Add(Path.Combine(
                localAppData, "Programs", "WARP AutoContinue", "bot.mjs"));
            candidates.Add(Path.Combine(userProfile, "warp-bot", "bot.mjs"));

            foreach (string candidate in candidates)
            {
                if (File.Exists(candidate)) return Path.GetDirectoryName(candidate);
            }
            return Path.Combine(localAppData, "WARP AutoContinue");
        }

        private static string ReadManifestDir(string manifestFile)
        {
            try
            {
                if (!File.Exists(manifestFile)) return null;
                var serializer = new JavaScriptSerializer();
                var data = serializer.Deserialize<Dictionary<string, object>>(
                    File.ReadAllText(manifestFile));
                object value;
                if (data != null && data.TryGetValue("installDir", out value) && value != null)
                {
                    return Convert.ToString(value, CultureInfo.InvariantCulture);
                }
            }
            catch
            {
                // ignore a broken manifest
            }
            return null;
        }

        private static string ReadRegistryString(string key, string name)
        {
            try
            {
                using (RegistryKey registryKey = Registry.CurrentUser.OpenSubKey(
                    key.Replace(@"HKCU\", string.Empty), false))
                {
                    if (registryKey != null)
                    {
                        object value = registryKey.GetValue(name);
                        if (value != null) return Convert.ToString(value, CultureInfo.InvariantCulture);
                    }
                }
            }
            catch
            {
                // ignore missing registry key
            }
            return null;
        }

        private static string ReadVersion(string botDir)
        {
            try
            {
                string file = Path.Combine(botDir, "version.json");
                if (!File.Exists(file)) return "1.1.1";
                var serializer = new JavaScriptSerializer();
                var data = serializer.Deserialize<Dictionary<string, object>>(
                    File.ReadAllText(file).TrimStart('\uFEFF'));
                object value;
                if (data != null && data.TryGetValue("version", out value) && value != null)
                {
                    return Convert.ToString(value, CultureInfo.InvariantCulture);
                }
            }
            catch
            {
                // ignore broken version.json
            }
            return "1.1.1";
        }

        private static string FindNode(string botDir)
        {
            var candidates = new List<string>();
            candidates.Add(Path.Combine(botDir, "runtime", "node", "node.exe"));
            try
            {
                string pathFile = Path.Combine(botDir, "node-path.txt");
                if (File.Exists(pathFile))
                {
                    string value = File.ReadAllText(pathFile).Trim();
                    if (value.Length > 0) candidates.Add(value);
                }
            }
            catch
            {
                // ignore
            }
            string registryNode = ReadRegistryString(
                @"HKCU\Software\WARPAutoContinue", "NodePath");
            if (!string.IsNullOrEmpty(registryNode)) candidates.Add(registryNode);
            candidates.Add(Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                "nodejs", "node.exe"));
            candidates.Add(Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                "nodejs", "node.exe"));

            foreach (string candidate in candidates)
            {
                if (File.Exists(candidate)) return candidate;
            }

            try
            {
                var psi = new ProcessStartInfo("where.exe", "node.exe");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                using (Process process = Process.Start(psi))
                {
                    string output = process.StandardOutput.ReadToEnd();
                    process.WaitForExit(3000);
                    foreach (string line in output.Split(new char[] { '\r', '\n' }))
                    {
                        string candidate = line.Trim();
                        if (candidate.Length > 0 && File.Exists(candidate)) return candidate;
                    }
                }
            }
            catch
            {
                // fall back to PATH resolution by CreateProcess
            }
            return "node.exe";
        }

        private bool IsBotRunning(out int pid)
        {
            pid = 0;
            try
            {
                if (!File.Exists(lockFile)) return false;
                string text = File.ReadAllText(lockFile).Trim();
                if (!int.TryParse(text, out pid)) return false;
                Process process = Process.GetProcessById(pid);
                return process.ProcessName.Equals("node", StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        private Dictionary<string, object> ReadStatus()
        {
            try
            {
                if (!File.Exists(statusFile)) return null;
                var serializer = new JavaScriptSerializer();
                return serializer.Deserialize<Dictionary<string, object>>(
                    File.ReadAllText(statusFile));
            }
            catch
            {
                return null;
            }
        }

        private static string CompactIp(string value)
        {
            // IPv6 addresses do not fit into the narrow status line next to
            // "Смена IP · WG Tunnel"; keep the recognizable head and tail.
            // The full value is available in the tooltip and the log.
            if (string.IsNullOrEmpty(value) || value.Length <= 18) return value;
            if (value.IndexOf(':') >= 0)
            {
                return value.Substring(0, 9) + "…" + value.Substring(value.Length - 6);
            }
            return value;
        }

        private static string GetString(Dictionary<string, object> data, string key)
        {
            object value;
            if (data != null && data.TryGetValue(key, out value) && value != null)
            {
                return Convert.ToString(value, CultureInfo.InvariantCulture);
            }
            return null;
        }

        private static int GetInt(Dictionary<string, object> data, string key)
        {
            object value;
            if (data != null && data.TryGetValue(key, out value) && value != null)
            {
                try
                {
                    return Convert.ToInt32(value, CultureInfo.InvariantCulture);
                }
                catch
                {
                    // ignore
                }
            }
            return 0;
        }

        private static Dictionary<string, object> GetObject(
            Dictionary<string, object> data,
            string key)
        {
            object value;
            if (data != null && data.TryGetValue(key, out value))
            {
                return value as Dictionary<string, object>;
            }
            return null;
        }

        private static object[] GetArray(Dictionary<string, object> data, string key)
        {
            object value;
            if (data != null && data.TryGetValue(key, out value) && value != null)
            {
                object[] array = value as object[];
                if (array != null) return array;

                // The generic JavaScriptSerializer overload returns ArrayList
                // for JSON arrays, while DeserializeObject returns object[].
                var list = value as System.Collections.ArrayList;
                if (list != null) return list.ToArray();

                var enumerable = value as System.Collections.IEnumerable;
                if (enumerable != null && !(value is string))
                {
                    var items = new List<object>();
                    foreach (object item in enumerable) items.Add(item);
                    return items.ToArray();
                }
            }
            return null;
        }

        private static string BestKey(Dictionary<string, object> dimension)
        {
            Dictionary<string, object> best = GetObject(dimension, "best");
            return best == null ? null : GetString(best, "key");
        }

        private static string FormatMostUsed(
            Dictionary<string, object> dimension,
            string prefix,
            int limit = 2)
        {
            object[] rows = GetArray(dimension, "mostUsed");
            if (rows == null || rows.Length == 0) return "—";

            var parts = new List<string>();
            for (int i = 0; i < rows.Length && i < limit; i++)
            {
                var row = rows[i] as Dictionary<string, object>;
                if (row == null) continue;
                string key = GetString(row, "key");
                if (string.IsNullOrEmpty(key)) continue;
                parts.Add(prefix + key + " (" + GetInt(row, "attempts") + ")");
            }
            return parts.Count > 0 ? string.Join(", ", parts.ToArray()) : "—";
        }

        private void AddStatRow(
            string label,
            Dictionary<string, object> dimension,
            string prefix)
        {
            var item = new ListViewItem(label);
            Dictionary<string, object> best = GetObject(dimension, "best");
            if (best == null)
            {
                item.SubItems.Add("—");
            }
            else
            {
                string key = GetString(best, "key") ?? "?";
                item.SubItems.Add(
                    prefix + key + "  " +
                    GetInt(best, "successes") + "/" + GetInt(best, "attempts"));
            }
            item.SubItems.Add(FormatMostUsed(dimension, prefix));
            item.ToolTipText =
                label + " — чаще: " + FormatMostUsed(dimension, prefix, 3);
            statsList.Items.Add(item);
        }

        private static string ComboLabel(Dictionary<string, object> combo)
        {
            if (combo == null) return null;

            var parts = new List<string>();
            string dns = GetString(combo, "dns");
            string endpoint = GetString(combo, "endpoint");
            string variant = GetString(combo, "variant");
            string awg = GetString(combo, "awg");
            if (!string.IsNullOrEmpty(dns)) parts.Add(dns);
            if (!string.IsNullOrEmpty(endpoint)) parts.Add(endpoint);
            if (!string.IsNullOrEmpty(variant)) parts.Add("I1 v" + variant);
            if (!string.IsNullOrEmpty(awg)) parts.Add("AWG " + awg);
            return parts.Count > 0 ? string.Join(" · ", parts.ToArray()) : null;
        }

        private static string FormatComboList(
            Dictionary<string, object> combo,
            int limit = 2)
        {
            object[] rows = GetArray(combo, "mostUsed");
            if (rows == null || rows.Length == 0) return "—";

            var parts = new List<string>();
            for (int i = 0; i < rows.Length && i < limit; i++)
            {
                var row = rows[i] as Dictionary<string, object>;
                if (row == null) continue;
                string label = ComboLabel(row);
                if (string.IsNullOrEmpty(label)) continue;
                parts.Add(label + " (" + GetInt(row, "attempts") + ")");
            }
            return parts.Count > 0 ? string.Join(", ", parts.ToArray()) : "—";
        }

        private void AddComboRow(Dictionary<string, object> learning)
        {
            var item = new ListViewItem("Комбинация");
            Dictionary<string, object> combo = GetObject(learning, "combo");
            Dictionary<string, object> best = GetObject(combo, "best");
            if (best == null)
            {
                item.SubItems.Add("—");
            }
            else
            {
                item.SubItems.Add(
                    ComboLabel(best) + "  " +
                    GetInt(best, "successes") + "/" + GetInt(best, "attempts"));
            }
            item.SubItems.Add(FormatComboList(combo));
            item.ToolTipText =
                "Лучшая полная комбинация — чаще: " + FormatComboList(combo, 3);
            statsList.Items.Add(item);
        }

        private static string FormatMutationList(
            Dictionary<string, object> order,
            int limit = 3)
        {
            object[] rows = GetArray(order, "mostUsed");
            if (rows == null || rows.Length == 0) return "—";

            var parts = new List<string>();
            for (int i = 0; i < rows.Length && i < limit; i++)
            {
                var row = rows[i] as Dictionary<string, object>;
                if (row == null) continue;
                string label = GetString(row, "label");
                if (string.IsNullOrEmpty(label)) label = GetString(row, "key");
                if (string.IsNullOrEmpty(label)) continue;
                parts.Add(
                    label + " " +
                    GetInt(row, "successes") + "/" + GetInt(row, "attempts"));
            }
            return parts.Count > 0 ? string.Join(", ", parts.ToArray()) : "—";
        }

        private void AddOrderRow(Dictionary<string, object> learning)
        {
            var item = new ListViewItem("Порядок");
            Dictionary<string, object> order = GetObject(learning, "order");
            string label = GetString(order, "label");
            item.SubItems.Add(string.IsNullOrEmpty(label) ? "—" : label);
            item.SubItems.Add(FormatMutationList(order));
            item.ToolTipText =
                "Порядок изменений: " + (string.IsNullOrEmpty(label) ? "—" : label);
            statsList.Items.Add(item);
        }

        private void UpdateStats(Dictionary<string, object> learning)
        {
            statsList.BeginUpdate();
            try
            {
                statsList.Items.Clear();
                if (learning == null)
                {
                    var empty = new ListViewItem("—");
                    empty.SubItems.Add("пока нет данных");
                    empty.SubItems.Add("—");
                    statsList.Items.Add(empty);
                    statsSummary.Text = "Статистика появится после первой ротации WARP.";
                    return;
                }

                AddStatRow("DNS", GetObject(learning, "dns"), "");
                AddStatRow("Endpoint", GetObject(learning, "endpoint"), "");
                AddStatRow("I1", GetObject(learning, "variant"), "v");
                AddStatRow("AWG", GetObject(learning, "awg"), "");
                AddComboRow(learning);
                AddOrderRow(learning);

                Dictionary<string, object> combo = GetObject(learning, "combo");
                Dictionary<string, object> bestCombo = GetObject(combo, "best");
                Dictionary<string, object> order = GetObject(learning, "order");
                string orderLabel = GetString(order, "label");

                if (bestCombo != null)
                {
                    statsSummary.Text =
                        "Лучшая комбинация: " + ComboLabel(bestCombo) +
                        " (" + GetInt(bestCombo, "successes") + "/" +
                        GetInt(bestCombo, "attempts") + ")" +
                        (string.IsNullOrEmpty(orderLabel)
                            ? ""
                            : "\nПорядок изменений: " + orderLabel);
                    return;
                }

                var parts = new List<string>();
                string dns = BestKey(GetObject(learning, "dns"));
                string endpoint = BestKey(GetObject(learning, "endpoint"));
                string variant = BestKey(GetObject(learning, "variant"));
                string awg = BestKey(GetObject(learning, "awg"));
                if (!string.IsNullOrEmpty(dns)) parts.Add("DNS " + dns);
                if (!string.IsNullOrEmpty(endpoint)) parts.Add(endpoint);
                if (!string.IsNullOrEmpty(variant)) parts.Add("I1 v" + variant);
                if (!string.IsNullOrEmpty(awg)) parts.Add("AWG " + awg);

                statsSummary.Text = parts.Count > 0
                    ? "Лучший набор: " + string.Join(" · ", parts.ToArray()) +
                      (string.IsNullOrEmpty(orderLabel)
                          ? ""
                          : "\nПорядок изменений: " + orderLabel)
                    : "Успешных ротаций пока нет — бот исследует варианты.";
            }
            finally
            {
                statsList.EndUpdate();
            }
        }

        private string RunNodeCapture(
            string arguments,
            int timeoutMs,
            out string stderr,
            out int exitCode)
        {
            stderr = "";
            exitCode = -1;
            ProcessStartInfo psi = new ProcessStartInfo(nodeExe, arguments);
            psi.WorkingDirectory = botDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;

            Process process = Process.Start(psi);
            Task<string> outputTask = process.StandardOutput.ReadToEndAsync();
            Task<string> errorTask = process.StandardError.ReadToEndAsync();
            if (!process.WaitForExit(timeoutMs))
            {
                try
                {
                    process.Kill();
                }
                catch
                {
                    // ignore
                }
                throw new Exception("таймаут проверки обновлений");
            }

            string stdout = outputTask.Result;
            stderr = errorTask.Result;
            exitCode = process.ExitCode;
            return stdout;
        }

        private void CheckUpdates(object sender, LinkLabelLinkClickedEventArgs e)
        {
            if (busy) return;

            busy = true;
            statusText.Text = "Проверяю обновления...";
            detailText.Text = "Соединяюсь с GitHub...";

            Task.Run(delegate
            {
                string error = null;
                string current = version;
                string latest = version;
                bool available = false;

                try
                {
                    string stderr;
                    int exitCode;
                    string stdout = RunNodeCapture(
                        "--update-check --json",
                        90000,
                        out stderr,
                        out exitCode);
                    var serializer = new JavaScriptSerializer();
                    var data = serializer.Deserialize<Dictionary<string, object>>(stdout);
                    if (data == null) throw new Exception("пустой ответ бота");

                    object okValue;
                    bool ok = !data.TryGetValue("ok", out okValue) ||
                        okValue == null ||
                        Convert.ToBoolean(okValue, CultureInfo.InvariantCulture);
                    if (!ok)
                    {
                        object errorValue;
                        data.TryGetValue("error", out errorValue);
                        throw new Exception(Convert.ToString(errorValue, CultureInfo.InvariantCulture));
                    }

                    object value;
                    if (data.TryGetValue("current", out value) && value != null)
                    {
                        current = Convert.ToString(value, CultureInfo.InvariantCulture);
                    }
                    if (data.TryGetValue("latest", out value) && value != null)
                    {
                        latest = Convert.ToString(value, CultureInfo.InvariantCulture);
                    }
                    if (data.TryGetValue("available", out value) && value != null)
                    {
                        available = Convert.ToBoolean(value, CultureInfo.InvariantCulture);
                    }
                }
                catch (Exception ex)
                {
                    string detail = ex.Message;
                    if (detail.Length > 800) detail = detail.Substring(0, 800);
                    error = detail;
                }

                try
                {
                    BeginInvoke(new Action(delegate
                    {
                        busy = false;
                        if (error != null)
                        {
                            MessageBox.Show(
                                this,
                                "Не удалось проверить обновления:\n" + error,
                                "WARP AutoContinue",
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Warning);
                            RefreshState();
                            return;
                        }

                        if (!available)
                        {
                            MessageBox.Show(
                                this,
                                "У вас последняя версия: " + current + ".",
                                "WARP AutoContinue",
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Information);
                            RefreshState();
                            return;
                        }

                        DialogResult answer = MessageBox.Show(
                            this,
                            "Доступна версия " + latest + " (у вас " + current + ").\n\n" +
                            "Установить сейчас? Бот будет перезапущен.",
                            "WARP AutoContinue",
                            MessageBoxButtons.YesNo,
                            MessageBoxIcon.Question);
                        if (answer != DialogResult.Yes)
                        {
                            RefreshState();
                            return;
                        }

                        StartUpdater();
                    }));
                }
                catch
                {
                    // form is closing
                }
            });
        }

        private void StartUpdater()
        {
            try
            {
                if (File.Exists(stopFlag)) File.Delete(stopFlag);

                string arguments =
                    "\"" + Path.Combine(botDir, "bot.mjs") + "\" " +
                    "--update --wait-pid " + Process.GetCurrentProcess().Id +
                    " --restart-app --wait-apply --json";
                ProcessStartInfo psi = new ProcessStartInfo(nodeExe, arguments);
                psi.WorkingDirectory = botDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;

                Process.Start(psi);
                MessageBox.Show(
                    this,
                    "Обновление запущено. Приложение закроется и откроется снова.",
                    "WARP AutoContinue",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
                Application.Exit();
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    this,
                    "Не удалось запустить обновление:\n" + ex.Message,
                    "WARP AutoContinue",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                RefreshState();
            }
        }

        private void RefreshState()
        {
            if (busy) return;

            int pid;
            running = IsBotRunning(out pid);

            Dictionary<string, object> status = ReadStatus();
            Dictionary<string, object> learning = GetObject(status, "learning");
            UpdateStats(learning);

            if (!running)
            {
                statusDot.ForeColor = Color.FromArgb(239, 68, 68);
                statusText.Text = "Бот выключен";
                detailText.Text = lastStopVpnOk
                    ? "Бот и VPN выключены. Нажми «Включить», чтобы снова следить за лимитами."
                    : "Нажми «Включить», чтобы следить за лимитами.";
                toggleButton.Text = "Включить";
                toggleButton.BackColor = Color.FromArgb(34, 197, 94);
                toggleButton.Enabled = true;
                return;
            }

            string state = GetString(status, "state") ?? "starting";
            string title = GetString(status, "title");
            string attempt = GetString(status, "attempt");
            string dns = GetString(status, "dns");
            string endpoint = GetString(status, "endpoint");
            string tunnel = GetString(status, "tunnel");
            string mode = GetString(status, "mode");
            string provider = GetString(status, "provider");
            string ip = GetString(status, "ip");
            string beforeIp = GetString(status, "beforeIp");
            string bestDns = GetString(status, "bestDns");
            string bestEndpoint = GetString(status, "bestEndpoint");
            string sessionsCount = GetString(status, "sessionsCount");
            string pendingCount = GetString(status, "pending");
            if (string.IsNullOrEmpty(bestDns))
                bestDns = BestKey(GetObject(learning, "dns"));
            if (string.IsNullOrEmpty(bestEndpoint))
                bestEndpoint = BestKey(GetObject(learning, "endpoint"));

            string label;
            Color color;
            switch (state)
            {
                case "watching":
                    label = mode == "ip-only" ? "Наблюдает · IP сменён" : "Наблюдает";
                    if (!string.IsNullOrEmpty(sessionsCount))
                        label += " · " + sessionsCount + " сессий";
                    if (!string.IsNullOrEmpty(pendingCount) && pendingCount != "0")
                        label += " · очередь " + pendingCount;
                    color = Color.FromArgb(34, 197, 94);
                    break;
                case "rotating":
                    if (mode == "ip-only")
                    {
                        label = "Меняет IP" +
                            (provider == "warp-cli" ? " · Cloudflare WARP" : " · WG Tunnel") +
                            (attempt != null ? " · попытка " + attempt : "");
                    }
                    else
                    {
                        label = "Меняет WARP" + (attempt != null ? " · попытка " + attempt : "");
                    }
                    color = Color.FromArgb(250, 204, 21);
                    break;
                case "limit":
                case "limit-again":
                    label = "Лимит" + (attempt != null ? " · попытка " + attempt : "");
                    color = Color.FromArgb(250, 204, 21);
                    break;
                case "error":
                    label = "Ошибка, повторяет";
                    color = Color.FromArgb(249, 115, 22);
                    break;
                case "watch-error":
                    label = "Ошибка наблюдения";
                    color = Color.FromArgb(249, 115, 22);
                    break;
                case "updating":
                    label = "Устанавливает обновление...";
                    color = Color.FromArgb(250, 204, 21);
                    break;
                case "starting":
                    label = "Запускается...";
                    color = Color.FromArgb(250, 204, 21);
                    break;
                default:
                    label = state;
                    color = Color.FromArgb(161, 161, 170);
                    break;
            }

            statusDot.ForeColor = color;
            statusText.Text = label;

            string detail = "";
            if (!string.IsNullOrEmpty(title)) detail += "Сессия: " + title;
            if (!string.IsNullOrEmpty(tunnel))
                detail += (detail.Length > 0 ? "\n" : "") + "Туннель: " + tunnel;
            if (!string.IsNullOrEmpty(dns))
            {
                detail += (detail.Length > 0 ? "\n" : "") + "Профиль: " + dns;
                if (!string.IsNullOrEmpty(endpoint)) detail += " · " + endpoint;
            }
            string fullIps = null;
            if (mode == "ip-only")
            {
                string via = provider == "warp-cli" ? "Cloudflare WARP" : "WG Tunnel";
                string ipText = "";
                if (!string.IsNullOrEmpty(ip))
                {
                    fullIps = string.IsNullOrEmpty(beforeIp)
                        ? ip
                        : beforeIp + " → " + ip;
                    ipText = ": " + CompactIp(ip);
                }
                detail += (detail.Length > 0 ? "\n" : "") + "Смена IP · " + via + ipText;
            }
            if (!string.IsNullOrEmpty(bestDns))
            {
                detail += (detail.Length > 0 ? " · " : "") + "лучший: " + bestDns;
                if (!string.IsNullOrEmpty(bestEndpoint)) detail += " · " + bestEndpoint;
            }
            if (detail.Length == 0) detail = "PID " + pid;
            detailText.Text = detail;
            if (detailTip != null)
            {
                string tooltip = detail;
                if (!string.IsNullOrEmpty(fullIps)) tooltip += "\n" + fullIps;
                detailTip.SetToolTip(detailText, tooltip);
            }

            toggleButton.Text = "Выключить";
            toggleButton.BackColor = Color.FromArgb(239, 68, 68);
            toggleButton.Enabled = true;
        }

        private void ToggleButtonClick(object sender, EventArgs e)
        {
            if (busy) return;

            int pid;
            bool isRunning = IsBotRunning(out pid);
            busy = true;
            toggleButton.Enabled = false;
            statusText.Text = isRunning ? "Останавливаю бота и VPN..." : "Запускаю...";
            detailText.Text = "";

            Task.Run(delegate
            {
                string error = null;
                try
                {
                    if (isRunning) StopBot(pid);
                    else StartBot();
                }
                catch (Exception ex)
                {
                    error = ex.Message;
                }

                try
                {
                    BeginInvoke(new Action(delegate
                    {
                        busy = false;
                        if (error != null)
                        {
                            MessageBox.Show(
                                this,
                                error,
                                "WARP AutoContinue",
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Error);
                        }
                        RefreshState();
                    }));
                }
                catch
                {
                    // form is closing
                }
            });
        }

        private void StartBot()
        {
            try
            {
                if (File.Exists(stopFlag)) File.Delete(stopFlag);
            }
            catch
            {
                // ignore
            }

            string vbs = Path.Combine(botDir, "start-hidden.vbs");
            ProcessStartInfo psi;
            if (File.Exists(vbs))
            {
                psi = new ProcessStartInfo("wscript.exe", "\"" + vbs + "\"");
            }
            else
            {
                psi = new ProcessStartInfo(nodeExe, "\"" + Path.Combine(botDir, "bot.mjs") + "\"");
                psi.WorkingDirectory = botDir;
            }

            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            Process.Start(psi);

            if (!WaitForBot(true, 15000))
            {
                throw new Exception("Бот не запустился за 15 секунд. Проверь bot.log.");
            }
            lastStopVpnOk = false;
        }

        private void StopBot(int pid)
        {
            ProcessStartInfo psi = new ProcessStartInfo(
                nodeExe,
                "\"" + Path.Combine(botDir, "bot.mjs") + "\" --stop");
            psi.WorkingDirectory = botDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;

            try
            {
                Process process = Process.Start(psi);
                process.WaitForExit(8000);
            }
            catch
            {
                // ignore, force stop below
            }

            // Disconnect the VPN immediately, even if the bot is still
            // winding down. The final call below catches a tunnel that the
            // bot managed to start during shutdown.
            try
            {
                StopVpn();
            }
            catch
            {
                // the final attempt below reports the error
            }

            if (!WaitForBot(false, 12000))
            {
                try
                {
                    ProcessStartInfo kill = new ProcessStartInfo(
                        "taskkill.exe",
                        "/PID " + pid + " /T /F");
                    kill.UseShellExecute = false;
                    kill.CreateNoWindow = true;
                    kill.WindowStyle = ProcessWindowStyle.Hidden;
                    Process killer = Process.Start(kill);
                    killer.WaitForExit(8000);
                }
                catch
                {
                    // ignore
                }

                try
                {
                    if (File.Exists(lockFile)) File.Delete(lockFile);
                }
                catch
                {
                    // ignore
                }
            }

            if (!WaitForBot(false, 5000))
            {
                throw new Exception("Не удалось остановить бота. Проверь bot.lock.");
            }

            try
            {
                StopVpn();
                lastStopVpnOk = true;
            }
            catch (Exception ex)
            {
                throw new Exception(
                    "Бот остановлен, но VPN не выключился: " + ex.Message);
            }
        }

        private void StopVpn()
        {
            ProcessStartInfo psi = new ProcessStartInfo(
                nodeExe,
                "\"" + Path.Combine(botDir, "bot.mjs") + "\" --stop-vpn");
            psi.WorkingDirectory = botDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;

            Process process = Process.Start(psi);
            Task<string> outputTask = process.StandardOutput.ReadToEndAsync();
            Task<string> errorTask = process.StandardError.ReadToEndAsync();

            if (!process.WaitForExit(25000))
            {
                try
                {
                    process.Kill();
                }
                catch
                {
                    // ignore
                }
                throw new Exception("таймаут выключения VPN");
            }

            string output = outputTask.Result;
            string error = errorTask.Result;
            if (process.ExitCode != 0)
            {
                string detail = (error + " " + output).Trim();
                if (detail.Length > 600) detail = detail.Substring(0, 600);
                throw new Exception(
                    string.IsNullOrEmpty(detail)
                        ? "код " + process.ExitCode
                        : detail);
            }
        }

        private bool WaitForBot(bool wantRunning, int timeoutMs)
        {
            Stopwatch stopwatch = Stopwatch.StartNew();
            while (stopwatch.ElapsedMilliseconds < timeoutMs)
            {
                int pid;
                bool now = IsBotRunning(out pid);
                if (now == wantRunning) return true;
                Thread.Sleep(250);
            }
            return false;
        }
    }
}
