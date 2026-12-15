using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

static class NativeForm
{
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool GetPhysicalCursorPos(out System.Drawing.Point position);

    [DllImport("kernel32.dll")]
    static extern void GetSystemTimePreciseAsFileTime(out long ticks);

    static void RecordTime(string path)
    {
        long ticks;
        if (Environment.OSVersion.Platform == PlatformID.Win32NT)
            GetSystemTimePreciseAsFileTime(out ticks);
        else
            ticks = DateTime.UtcNow.ToFileTimeUtc();
        long nanos = checked((ticks - 116444736000000000L) * 100L);
        File.WriteAllText(path, nanos.ToString(System.Globalization.CultureInfo.InvariantCulture));
    }

    static void Enter(string output, string label)
    {
        RecordTime(output + ".entered_at");
        var position = Cursor.Position;
        if (Environment.OSVersion.Platform == PlatformID.Win32NT && !GetPhysicalCursorPos(out position))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        File.WriteAllText(output + ".position", position.X + " " + position.Y);
        File.WriteAllText(output + ".hover", label);
    }

    static string Probe(Control control)
    {
        var center = control.PointToScreen(new System.Drawing.Point(control.Width / 2, control.Height / 2));
        return center.X + " " + center.Y;
    }

    [STAThread]
    static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        var window = new Form { Text = args[0], Width = 400, Height = 250, StartPosition = FormStartPosition.CenterScreen };
        var draft = new TextBox { AccessibleName = "Draft", Left = 20, Top = 20, Width = 330 };
        var apply = new Button { Text = "Apply", Left = 20, Top = 60, Width = 160, Height = 30 };
        var cancel = new Button { Text = "Cancel", Left = 190, Top = 60, Width = 160, Height = 30 };
        var receipt = new Label { Text = "Ready", Left = 20, Top = 110, AutoSize = true };
        int clicks = 0;
        var secret = new TextBox { AccessibleName = "Private", UseSystemPasswordChar = true,
            Text = "SyntheticOnly", Left = 20, Top = 150, Width = 330 };
        var accent = new Button { Text = "A\u00e7\u00e3o", Left = 20, Top = 180, Width = 160, Height = 26 };
        window.Controls.AddRange(new Control[] { draft, apply, cancel, receipt, accent });
        if (args.Length == 3 && args[2] == "--probe") {
            window.Controls.Add(secret);
            var timer = new Timer { Interval = 50 };
            timer.Tick += delegate {
                if (!File.Exists(args[1] + ".done")) return;
                timer.Stop();
                secret.Dispose();
                File.WriteAllText(args[1] + ".removed", "");
                timer.Dispose();
            };
            timer.Start();
        }
        draft.MouseEnter += delegate { Enter(args[1], "Draft"); };
        apply.MouseEnter += delegate { Enter(args[1], "Apply"); };
        cancel.MouseEnter += delegate { Enter(args[1], "Cancel"); };
        cancel.Click += delegate { File.WriteAllText(args[1], "Cancelled"); };
        window.Shown += delegate {
            File.WriteAllLines(args[1] + ".probes", new[] { Probe(apply), Probe(secret), Probe(cancel), Probe(accent) });
            File.WriteAllText(args[1], receipt.Text);
        };
        apply.Click += delegate {
            RecordTime(args[1] + ".clicked_at");
            clicks++;
            receipt.Text = "Applied " + clicks + ": " + draft.Text;
            receipt.Refresh();
            File.WriteAllText(args[1], receipt.Text);
        };
        Application.Run(window);
    }
}
