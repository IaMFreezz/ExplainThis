using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

internal static class NativeHost
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly Regex OriginPattern = new Regex(@"\Achrome-extension://[a-p]{32}\z");
    private static readonly Regex KeyPattern = new Regex(@"\A[A-Za-z0-9_-]{12,512}\z");
    private static Configuration config;
    private static Process server;
    private static string mode;

    public sealed class Configuration
    {
        public string origin { get; set; }
        public string projectDirectory { get; set; }
        public string nodePath { get; set; }
    }

    public sealed class Request
    {
        public string id { get; set; }
        public string action { get; set; }
        public string key { get; set; }
        public string mode { get; set; }
    }

    public static int Main(string[] args)
    {
        try
        {
            string directory = AppDomain.CurrentDomain.BaseDirectory;
            config = Json.Deserialize<Configuration>(File.ReadAllText(Path.Combine(directory, "host-config.json")));
            if (args.Length == 0 || config == null || !OriginPattern.IsMatch(config.origin ?? "") ||
                args[0].TrimEnd('/') != config.origin) return 1;

            using (var input = new BinaryReader(Console.OpenStandardInput(), Encoding.UTF8))
            using (var output = new BinaryWriter(Console.OpenStandardOutput(), Encoding.UTF8))
            {
                for (;;)
                {
                    var header = input.ReadBytes(4);
                    if (header.Length == 0) break;
                    if (header.Length != 4) return 1;
                    int size = BitConverter.ToInt32(header, 0);
                    if (size < 2 || size > 4096) return 1;
                    var bytes = input.ReadBytes(size);
                    if (bytes.Length != size) return 1;
                    var request = Json.Deserialize<Request>(Encoding.UTF8.GetString(bytes));
                    if (request == null || String.IsNullOrEmpty(request.id) || request.id.Length > 64) return 1;
                    string code;
                    try { code = Handle(request); }
                    catch (Win32Exception) { code = "windows-error"; }
                    catch (IOException) { code = "windows-error"; }
                    catch (CryptographicException) { code = "windows-error"; }
                    var response = Encoding.UTF8.GetBytes(Json.Serialize(new {
                        id = request.id, code = code, hasKey = Credentials.Exists(config.origin),
                        mode = Running() ? mode : null
                    }));
                    output.Write(response.Length);
                    output.Write(response);
                    output.Flush();
                }
            }
            return 0;
        }
        catch (Exception) { return 1; }
        finally { StopServer(); }
    }

    private static string Handle(Request request)
    {
        switch (request.action)
        {
            case "status": return "status";
            case "save":
                if (!KeyPattern.IsMatch(request.key ?? "")) return "invalid-format";
                Credentials.Save(config.origin, request.key);
                if (mode == "groq") StopServer();
                return "saved";
            case "remove":
                Credentials.Remove(config.origin);
                if (mode == "groq") StopServer();
                return "removed";
            case "verify":
                var key = Credentials.Read(config.origin);
                return key == null ? "missing-key" : VerifyGroq(key);
            case "start":
                return request.mode == "demo" || request.mode == "groq" ? StartServer(request.mode) : "unknown-action";
            case "stop":
                StopServer();
                return "stopped";
            default: return "unknown-action";
        }
    }

    private static string VerifyGroq(string key)
    {
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        var request = (HttpWebRequest)WebRequest.Create("https://api.groq.com/openai/v1/models");
        request.AllowAutoRedirect = false;
        request.Timeout = 8000;
        request.Headers[HttpRequestHeader.Authorization] = "Bearer " + key;
        try
        {
            using (var response = (HttpWebResponse)request.GetResponse())
                return response.StatusCode == HttpStatusCode.OK ? "verified" : "groq-unavailable";
        }
        catch (WebException error)
        {
            using (var response = error.Response as HttpWebResponse)
            {
                if (response == null) return "groq-unavailable";
                if (response.StatusCode == HttpStatusCode.Unauthorized ||
                    response.StatusCode == HttpStatusCode.Forbidden) return "invalid-key";
                return (int)response.StatusCode == 429 ? "groq-limit" : "groq-unavailable";
            }
        }
    }

    private static bool Running()
    {
        return server != null && !server.HasExited;
    }

    private static string StartServer(string requestedMode)
    {
        if (Running() && mode == requestedMode) return "started";
        string key = requestedMode == "groq" ? Credentials.Read(config.origin) : null;
        if (requestedMode == "groq" && key == null) return "missing-key";
        if (!File.Exists(config.nodePath) ||
            !File.Exists(Path.Combine(config.projectDirectory, "server", "index.js"))) return "project-missing";

        StopServer();
        var info = new ProcessStartInfo(config.nodePath, "server/index.js --native" +
            (requestedMode == "demo" ? " --demo" : ""));
        info.WorkingDirectory = config.projectDirectory;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardInput = true;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        info.EnvironmentVariables["EXPLAINTHIS_EXTENSION_ORIGIN"] = config.origin;
        info.EnvironmentVariables.Remove("GROQ_API_KEY");
        if (key != null) info.EnvironmentVariables["GROQ_API_KEY"] = key;

        server = Process.Start(info);
        server.BeginErrorReadLine();
        var line = server.StandardOutput.ReadLineAsync();
        string result = line.Wait(7000) ? line.Result : null;
        if (result == "ready" && Running())
        {
            mode = requestedMode;
            return "started";
        }
        StopServer();
        return result == "port-in-use" ? "port-in-use" : "start-failed";
    }

    private static void StopServer()
    {
        var child = server;
        server = null;
        mode = null;
        if (child == null) return;
        using (child)
        {
            try
            {
                if (child.HasExited) return;
                child.StandardInput.Close();
                if (!child.WaitForExit(1500)) child.Kill();
                child.WaitForExit(1500);
            }
            catch (InvalidOperationException) { }
            catch (Win32Exception) { }
            catch (IOException) { }
        }
    }

    private static class Credentials
    {
        private static string KeyFile(string origin)
        {
            string id = origin.Substring("chrome-extension://".Length);
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "groq-" + id + ".bin");
        }

        internal static bool Exists(string origin)
        {
            return File.Exists(KeyFile(origin));
        }

        internal static string Read(string origin)
        {
            byte[] encoded;
            try { encoded = File.ReadAllBytes(KeyFile(origin)); }
            catch (FileNotFoundException) { return null; }
            var plaintext = ProtectedData.Unprotect(encoded, Encoding.UTF8.GetBytes(origin), DataProtectionScope.CurrentUser);
            try { return Encoding.UTF8.GetString(plaintext); }
            finally { Array.Clear(plaintext, 0, plaintext.Length); }
        }

        internal static void Save(string origin, string key)
        {
            string target = KeyFile(origin);
            string staged = target + "." + Guid.NewGuid().ToString("N");
            var plaintext = Encoding.UTF8.GetBytes(key);
            try
            {
                var encoded = ProtectedData.Protect(plaintext, Encoding.UTF8.GetBytes(origin), DataProtectionScope.CurrentUser);
                File.WriteAllBytes(staged, encoded);
                if (File.Exists(target)) File.Replace(staged, target, null);
                else File.Move(staged, target);
            }
            finally
            {
                Array.Clear(plaintext, 0, plaintext.Length);
                File.Delete(staged);
            }
        }

        internal static void Remove(string origin)
        {
            File.Delete(KeyFile(origin));
        }
    }
}
