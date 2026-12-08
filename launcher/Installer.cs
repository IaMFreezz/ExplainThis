using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class Installer
{
    private const string HostName = "com.explainthis.launcher";
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    public sealed class ExtensionManifest
    {
        public string key { get; set; }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        bool check = args.Length == 1 && args[0] == "--check";
        try
        {
            string project = AppDomain.CurrentDomain.BaseDirectory;
            string origin = GetOrigin(project);
            string node = FindNode();
            if (check) return 0;

            Install(project, origin, node);
            MessageBox.Show("Помічник ExplainThis встановлено для Chrome і Edge. Відкрийте ExplainThis → Налаштування → Сервер і ключ Groq.",
                "ExplainThis", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 0;
        }
        catch (Exception error)
        {
            if (!check) MessageBox.Show(error.Message, "Встановлення ExplainThis",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static string GetOrigin(string project)
    {
        string manifest = Path.Combine(project, "extension", "manifest.json");
        if (!File.Exists(manifest) || !File.Exists(Path.Combine(project, "server", "index.js")))
            throw new InvalidOperationException("Розпакуйте весь проєкт і запустіть інсталятор із папки, де є папки extension та server.");

        string key = Json.Deserialize<ExtensionManifest>(File.ReadAllText(manifest)).key;
        using (var hash = SHA256.Create())
        {
            byte[] digest = hash.ComputeHash(Convert.FromBase64String(key));
            var id = new StringBuilder();
            for (int i = 0; i < 16; i++)
            {
                id.Append((char)('a' + (digest[i] >> 4)));
                id.Append((char)('a' + (digest[i] & 15)));
            }
            if (id.ToString() != BuildIdentity.ExtensionId)
                throw new InvalidOperationException("Цей інсталятор призначений для іншої збірки ExplainThis. Завантажте інсталятор разом із відповідною версією проєкту.");
            return "chrome-extension://" + id;
        }
    }

    private static string FindNode()
    {
        string programFiles = Environment.GetEnvironmentVariable("ProgramW6432") ?? Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string standardDirectory = Path.Combine(programFiles, "nodejs");
        string searchPath = standardDirectory + ";" + (Environment.GetEnvironmentVariable("PATH") ?? "");
        foreach (string entry in searchPath.Split(';'))
        {
            string folder = entry.Trim().Trim('"');
            if (folder.Length == 0 || !Path.IsPathRooted(folder)) continue;
            string executable = Path.Combine(folder, "node.exe");
            if (!File.Exists(executable)) continue;
            try
            {
                var info = new ProcessStartInfo(executable, "--version") {
                    UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true
                };
                using (var process = Process.Start(info))
                {
                    if (!process.WaitForExit(5000)) { process.Kill(); continue; }
                    string version = process.StandardOutput.ReadToEnd().Trim();
                    int major;
                    if (process.ExitCode == 0 && version.StartsWith("v") &&
                        Int32.TryParse(version.Substring(1).Split('.')[0], out major) && major >= 22)
                        return executable;
                }
            }
            catch (System.ComponentModel.Win32Exception) { }
        }
        throw new InvalidOperationException("Встановіть Node.js 22 або новіший із nodejs.org, потім знову відкрийте цей інсталятор.");
    }

    private static void Install(string project, string origin, string node)
    {
        string directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "ExplainThis", "NativeHost", BuildIdentity.ExtensionId);
        Directory.CreateDirectory(directory);
        string executable = Path.Combine(directory, "ExplainThisHost.exe");
        using (var embedded = Assembly.GetExecutingAssembly().GetManifestResourceStream("ExplainThisHost"))
        using (var bytes = new MemoryStream())
        {
            embedded.CopyTo(bytes);
            WriteIfChanged(executable, bytes.ToArray());
        }

        var config = new { origin, projectDirectory = project, nodePath = node };
        var manifest = new {
            name = HostName, description = "ExplainThis local server launcher", path = executable,
            type = "stdio", allowed_origins = new[] { origin + "/" }
        };
        string manifestPath = Path.Combine(directory, "native-host.json");
        WriteIfChanged(Path.Combine(directory, "host-config.json"), Encoding.UTF8.GetBytes(Json.Serialize(config)));
        WriteIfChanged(manifestPath, Encoding.UTF8.GetBytes(Json.Serialize(manifest)));

        Register(@"Software\Google\Chrome\NativeMessagingHosts", manifestPath);
        Register(@"Software\Microsoft\Edge\NativeMessagingHosts", manifestPath);
    }

    private static void WriteIfChanged(string path, byte[] bytes)
    {
        bool exists = File.Exists(path);
        if (exists && System.Linq.Enumerable.SequenceEqual(File.ReadAllBytes(path), bytes)) return;
        string temporary = path + "." + Guid.NewGuid().ToString("N");
        try
        {
            File.WriteAllBytes(temporary, bytes);
            if (exists) File.Replace(temporary, path, null);
            else File.Move(temporary, path);
        }
        catch (IOException)
        {
            throw new IOException("Не вдалося оновити помічник. Закрийте Chrome й Edge та знову відкрийте інсталятор.");
        }
        finally { File.Delete(temporary); }
    }

    private static void Register(string parent, string manifest)
    {
        using (var key = Registry.CurrentUser.CreateSubKey(parent + "\\" + HostName))
            key.SetValue("", manifest, RegistryValueKind.String);
    }
}
