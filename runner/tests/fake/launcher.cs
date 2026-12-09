// A fake program's .exe on Windows, where the runner starts CLAUDE_BIN and GH_BIN by their path,
// with no shell, and takes only an .exe. A copy of this program named claude.exe reads
// claude.target beside it: the program to start on its first line, then one leading argument per
// line. It starts that program with those arguments and then the rest of its own command line
// exactly as Windows gave it, never re-quoted, so every argument arrives as the runner sent it.
// The child inherits stdin, stdout and stderr; this program waits for it and exits with its code.
// runner/tests/fake/programs.ts builds it with .NET Framework's csc.exe.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;

public static class Launcher
{
    public static int Main()
    {
        // A console event reaches every process on the console; the child decides, this one waits.
        Console.CancelKeyPress += (sender, e) => e.Cancel = true;
        string self = Assembly.GetEntryAssembly().Location;
        string[] lines = File.ReadAllLines(Path.ChangeExtension(self, ".target"), new UTF8Encoding(false));
        StringBuilder command = new StringBuilder();
        for (int i = 1; i < lines.Length; i++)
        {
            if (command.Length > 0) command.Append(' ');
            command.Append(Quote(lines[i]));
        }
        string rest = Rest(Environment.CommandLine);
        if (rest.Length > 0)
        {
            if (command.Length > 0) command.Append(' ');
            command.Append(rest);
        }
        ProcessStartInfo start = new ProcessStartInfo(lines[0], command.ToString());
        start.UseShellExecute = false;
        using (Process child = Process.Start(start))
        {
            child.WaitForExit();
            return child.ExitCode;
        }
    }

    // The command line after this program's own name, which the C runtime reads as argv[0]: a
    // quoted name ends at the next quote, any other at the first space or tab.
    static string Rest(string line)
    {
        int i = 0;
        if (i < line.Length && line[i] == '"')
        {
            i++;
            while (i < line.Length && line[i] != '"') i++;
            if (i < line.Length) i++;
        }
        else
        {
            while (i < line.Length && line[i] != ' ' && line[i] != '\t') i++;
        }
        while (i < line.Length && (line[i] == ' ' || line[i] == '\t')) i++;
        return line.Substring(i);
    }

    // One argument quoted so the C runtime reads it back unchanged.
    static string Quote(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
        StringBuilder quoted = new StringBuilder("\"");
        for (int i = 0; ; i++)
        {
            int slashes = 0;
            while (i < arg.Length && arg[i] == '\\')
            {
                slashes++;
                i++;
            }
            if (i == arg.Length)
            {
                quoted.Append('\\', slashes * 2);
                break;
            }
            if (arg[i] == '"')
            {
                quoted.Append('\\', slashes * 2 + 1);
                quoted.Append('"');
            }
            else
            {
                quoted.Append('\\', slashes);
                quoted.Append(arg[i]);
            }
        }
        quoted.Append('"');
        return quoted.ToString();
    }
}
