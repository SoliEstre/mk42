using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace Mark42.Hub;

/// <summary>
/// 진행 창(계약 C3, <c>mk42-hub.exe --progress &lt;launch-progress.json&gt;</c>): 첫 실행 때 확장 설치·창 띄우기를 기다리는 동안
/// 무엇을 하는지 보여 주는 작은 창이에요. WebView2 없이 바로 떠요. 판단은 <see cref="ProgressTracker"/>, 여기는 그리기만.
/// 절대 포커스를 가져가지 않아요(<see cref="ShowWithoutActivation"/>) — 이 창이 뜨는 동안 Mk42 창이 OS 키로 명령을 보내는데,
/// 포커스를 뺏으면 그 키가 막혀요(«입력만 되고 안 보내짐»). 보통은 가운데에 뜨고 늘 위(TopMost)도 아니에요.
/// 에이전트 창 목록 판(<see cref="ProgressSnapshot.IsWindowList"/>)이면 왼쪽 아래(에이전트 패널·입력칸은 오른쪽)에
/// 늘 위로 떠 있다가 끝나면 늘 위를 풀고, 눌러도 활성화되지 않아요(WM_MOUSEACTIVATE → MA_NOACTIVATE).
/// «숨기기»는 이 창만 닫아요(준비는 데몬이 계속해요).
/// </summary>
internal sealed class ProgressForm : Form
{
    /// <summary>창 폭(96 DPI 기준 — AutoScaleMode.Dpi가 키워요)</summary>
    public const int LogicalWidth = 380;
    private const int PadX = 16;
    /// <summary>창 목록 판을 작업 영역 왼쪽 아래 모서리에서 띄우는 거리(96 DPI 기준)</summary>
    private const int EdgeMargin = 12;

    private readonly string _path;
    private readonly ProgressTracker _tracker;
    private readonly System.Windows.Forms.Timer _timer = new() { Interval = 250 };
    private readonly Palette _p;
    private readonly Label _title;
    private readonly (Label Glyph, Label Text, Label Detail)[] _rows = new (Label, Label, Label)[ProgressSnapshot.MaxSteps];
    private readonly Label _error;
    private readonly ProgressBar _bar;
    private readonly Button _button;
    private readonly ToolTip _tip = new() { ShowAlways = true }; // 활성화되지 않는 창이라 ShowAlways가 있어야 떠요
    private readonly Icon _icon;
    private int _frame;
    private ProgressPhase? _shownPhase;
    /// <summary>지금 늘 위(TopMost)로 올려 둔 상태인지 — Form.TopMost 대신 직접 SetWindowPos(NOACTIVATE)로 바꿔요</summary>
    private bool _pinned;
    /// <summary>사용자가 창을 끌어 옮겼으면 더는 왼쪽 아래로 되돌리지 않아요</summary>
    private bool _userMoved;
    /// <summary>이동 루프(제목 표시줄 끌기) 안인지 — 그동안은 위치를 건드리지 않아요(WM_TIMER가 루프 안에서도 돌아요)</summary>
    private bool _moving;
    /// <summary>이동 루프가 시작될 때의 위치 — 제목만 눌렀다 뗀 것(위치 그대로)은 옮긴 것으로 치지 않아요</summary>
    private Point _moveStart;

    public ProgressForm(string path, ProgressTracker tracker)
    {
        _path = path;
        _tracker = tracker;
        _p = Palette.Current();
        _icon = HubIcon.CreateApp();

        SuspendLayout();
        AutoScaleDimensions = new SizeF(96F, 96F);
        AutoScaleMode = AutoScaleMode.Dpi;
        Font = new Font("Segoe UI", 9F);
        Icon = _icon;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = true;
        ShowInTaskbar = true;
        TopMost = false;
        StartPosition = FormStartPosition.Manual;
        Location = Screen.PrimaryScreen!.WorkingArea.Location; // 기본 화면의 DPI로 만들어지게(가운데 맞춤은 OnLoad)
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        BackColor = _p.Back;
        ForeColor = _p.Fore;

        int content = LogicalWidth - 2 * PadX;
        var root = new TableLayoutPanel
        {
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            ColumnCount = 1,
            Padding = new Padding(PadX, 14, PadX, 12),
            Margin = Padding.Empty,
            MinimumSize = new Size(LogicalWidth, 0),
            MaximumSize = new Size(LogicalWidth, 0),
        };
        root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));

        _title = new Label
        {
            AutoSize = false,
            AutoEllipsis = true,
            UseMnemonic = false,
            Dock = DockStyle.Fill,
            Height = 26,
            TextAlign = ContentAlignment.MiddleLeft,
            Font = new Font("Segoe UI Semibold", 11F),
            Margin = new Padding(0, 0, 0, 6),
        };
        root.Controls.Add(_title);

        var steps = new TableLayoutPanel
        {
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            ColumnCount = 3,
            RowCount = ProgressSnapshot.MaxSteps,
            Dock = DockStyle.Fill,
            Margin = Padding.Empty,
        };
        steps.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        steps.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        steps.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        var glyphFont = new Font("Segoe UI Symbol", 9.75F);
        for (int i = 0; i < _rows.Length; i++)
        {
            steps.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            var glyph = new Label
            {
                AutoSize = false, Size = new Size(22, 22), Margin = Padding.Empty, UseMnemonic = false,
                TextAlign = ContentAlignment.MiddleLeft, Font = glyphFont, Visible = false,
            };
            var text = new Label
            {
                AutoSize = false, AutoEllipsis = true, Dock = DockStyle.Fill, Height = 22, Margin = Padding.Empty, UseMnemonic = false,
                TextAlign = ContentAlignment.MiddleLeft, Visible = false,
            };
            var detail = new Label
            {
                AutoSize = true, Anchor = AnchorStyles.Right, Margin = new Padding(8, 0, 0, 0), UseMnemonic = false,
                MaximumSize = new Size(150, 22), ForeColor = _p.Dim, Visible = false,
            };
            steps.Controls.Add(glyph, 0, i);
            steps.Controls.Add(text, 1, i);
            steps.Controls.Add(detail, 2, i);
            _rows[i] = (glyph, text, detail);
        }
        root.Controls.Add(steps);

        _error = new Label
        {
            AutoSize = true, MaximumSize = new Size(content, 0), Margin = new Padding(0, 8, 0, 0), UseMnemonic = false,
            ForeColor = _p.Fail, Visible = false,
        };
        root.Controls.Add(_error);

        _bar = new ProgressBar
        {
            Style = ProgressBarStyle.Marquee, MarqueeAnimationSpeed = 30, Dock = DockStyle.Fill, Height = 6,
            Margin = new Padding(0, 12, 0, 0),
        };
        root.Controls.Add(_bar);

        var buttons = new FlowLayoutPanel
        {
            AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, FlowDirection = FlowDirection.RightToLeft,
            WrapContents = false, Dock = DockStyle.Fill, Margin = new Padding(0, 12, 0, 0),
        };
        _button = new NoFocusButton { AutoSize = true, MinimumSize = new Size(88, 28), Margin = Padding.Empty, UseMnemonic = false };
        if (_p.Dark)
        {
            _button.FlatStyle = FlatStyle.Flat;
            _button.BackColor = _p.ButtonBack;
            _button.ForeColor = _p.Fore;
            _button.FlatAppearance.BorderColor = _p.ButtonBorder;
        }
        // System(기본 BUTTON 컨트롤)은 눌릴 때 스스로 SetFocus해서 창을 활성화해요 — WinForms가 그리는 Standard로 둬요
        else _button.FlatStyle = FlatStyle.Standard;
        _button.Click += (_, _) => Close();
        buttons.Controls.Add(_button);
        root.Controls.Add(buttons);
        CancelButton = _button;

        Controls.Add(root);
        ResumeLayout(false);
        PerformLayout();

        _timer.Tick += (_, _) => OnTick();
    }

    /// <summary>뜰 때도 활성화하지 않아요(SW_SHOWNOACTIVATE) — 첫 실행 창도 키를 보내니 늘 그래요</summary>
    protected override bool ShowWithoutActivation => true;

    protected override void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        Render(); // 창 목록 판이면 여기서 늘 위·왼쪽 아래로 놓여요
        PerformLayout();
        if (_tracker.Current?.IsWindowList != true)
        {
            var wa = Screen.PrimaryScreen!.WorkingArea;
            Location = new Point(wa.X + Math.Max(0, (wa.Width - Width) / 2), wa.Y + Math.Max(0, (wa.Height - Height) / 2));
        }
        _timer.Start();
    }

    protected override void WndProc(ref Message m)
    {
        // 창 목록 판: 눌러도(«숨기기» 포함) 활성화하지 않아요 — 키를 보내는 Mk42 창의 포커스를 지켜요.
        // WS_EX_NOACTIVATE는 최소화한 창을 작업 표시줄에서 되살리지 못하게 해서 쓰지 않아요.
        if (m.Msg == WM_MOUSEACTIVATE && _tracker.Current?.IsWindowList == true)
        {
            m.Result = MA_NOACTIVATE;
            return;
        }
        if (m.Msg == WM_ENTERSIZEMOVE)
        {
            _moving = true;
            _moveStart = Location;
        }
        else if (m.Msg == WM_EXITSIZEMOVE)
        {
            _moving = false;
            if (Location != _moveStart) _userMoved = true;
        }
        base.WndProc(ref m);
    }

    /// <summary>최소화했다 되살리면 왼쪽 아래로 다시 붙여요(사용자가 옮기기 전까지)</summary>
    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        if (IsHandleCreated && WindowState == FormWindowState.Normal && !_userMoved && _tracker.Current?.IsWindowList == true) PlaceBottomLeft();
    }

    /// <summary>제목 표시줄: 다른 Mk42 창과 같은 빨간 판 + 금색 글자(HubForm). 어두운 테마면 테두리 등도 어둡게.</summary>
    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        int dark = _p.Dark ? 1 : 0;
        DwmSetWindowAttribute(Handle, DWMWA_USE_IMMERSIVE_DARK_MODE, ref dark, sizeof(int));
        if (SystemInformation.HighContrast) return;
        int caption = HubForm.ColorRef(0x7a, 0x10, 0x18), text = HubForm.ColorRef(0xf7, 0xcd, 0x5c);
        DwmSetWindowAttribute(Handle, DWMWA_CAPTION_COLOR, ref caption, sizeof(int));
        DwmSetWindowAttribute(Handle, DWMWA_BORDER_COLOR, ref caption, sizeof(int));
        DwmSetWindowAttribute(Handle, DWMWA_TEXT_COLOR, ref text, sizeof(int));
    }

    private void OnTick()
    {
        var tick = _tracker.Step(ProgressFile.Read(_path), DateTimeOffset.UtcNow);
        _frame++;
        if (tick.Close)
        {
            _timer.Stop();
            Close();
            return;
        }
        if (tick.Changed || tick.Phase != _shownPhase) Render();
        else Spin();
    }

    private void Render()
    {
        var s = _tracker.Current;
        var phase = _tracker.Phase;
        bool ko = Strings.IsKoreanLang(s?.Lang);
        bool windows = s?.IsWindowList == true;
        var title = s?.Title ?? (windows ? Strings.ProgressWindowsTitle(ko) : Strings.ProgressTitle(ko));
        SetText(this, title);
        SetText(_title, title);
        var steps = s?.Steps ?? [];
        for (int i = 0; i < _rows.Length; i++)
        {
            var (glyph, text, detail) = _rows[i];
            bool show = i < steps.Count;
            if (show)
            {
                var step = steps[i];
                SetText(glyph, ProgressSnapshot.Glyph(step.State, _frame));
                glyph.ForeColor = GlyphColor(step.State);
                SetText(text, step.Label);
                text.ForeColor = step.State is ProgressStepState.Pending or ProgressStepState.Skipped ? _p.Dim : _p.Fore;
                SetText(detail, step.Detail ?? "");
            }
            var tip = show ? ProgressSnapshot.Tip(steps[i]) : null;
            SetTip(text, tip);
            SetTip(detail, tip);
            glyph.Visible = show;
            text.Visible = show;
            detail.Visible = show && i < steps.Count && steps[i].Detail is not null;
        }
        SetText(_error, s?.Error ?? "");
        _error.Visible = s?.Error is not null;
        if (phase == ProgressPhase.Failed) _bar.Visible = false;
        else
        {
            _bar.Visible = true;
            if (phase == ProgressPhase.Finished)
            {
                _bar.Style = ProgressBarStyle.Continuous;
                _bar.Value = _bar.Maximum;
            }
            else if (windows)
            {
                // 창 목록: 끝난 줄 / 전체 줄로 채워요
                var (terminal, total) = s!.Completion;
                int max = Math.Max(1, total);
                if (_bar.Style != ProgressBarStyle.Continuous) _bar.Style = ProgressBarStyle.Continuous;
                if (_bar.Value > max) _bar.Value = max;
                _bar.Maximum = max;
                _bar.Value = Math.Clamp(terminal, 0, max);
            }
            else if (_bar.Style != ProgressBarStyle.Marquee) _bar.Style = ProgressBarStyle.Marquee;
        }
        SetText(_button, phase == ProgressPhase.Failed ? Strings.ProgressClose(ko) : Strings.ProgressHide(ko));
        _shownPhase = phase;
        // 창 목록이면 늘 위(끝나거나 실패하면 풀어요) + 왼쪽 아래. 줄이 늘어 창이 커져도 아래 모서리를 지켜요(사용자가 옮기기 전까지).
        SetPinned(windows && phase is not (ProgressPhase.Finished or ProgressPhase.Failed or ProgressPhase.Gone));
        if (windows && !_userMoved) PlaceBottomLeft();
    }

    /// <summary>기본 화면 작업 영역의 왼쪽 아래(레이아웃 뒤의 실제 크기·DPI로 재요)</summary>
    private void PlaceBottomLeft()
    {
        // 끄는 중이거나 최소화(-32000 위치·캡션 높이)면 건드리지 않아요 — 되살릴 때 OnResize가 다시 붙여요
        if (!IsHandleCreated || _moving || WindowState != FormWindowState.Normal) return;
        PerformLayout();
        var wa = Screen.PrimaryScreen!.WorkingArea;
        int margin = LogicalToDeviceUnits(EdgeMargin);
        var at = new Point(wa.X + margin, Math.Max(wa.Y, wa.Bottom - Height - margin));
        if (Location != at) Location = at; // SetBoundsCore는 SWP_NOACTIVATE로 옮겨요
    }

    /// <summary>
    /// 늘 위 켜기·끄기. Form.TopMost는 쓰지 않아요 — 그 setter는 SWP_NOACTIVATE 없이 SetWindowPos하고, 보일 때 TopMost면
    /// 컨트롤에 포커스를 줘서 창이 활성화될 수 있어요.
    /// </summary>
    private void SetPinned(bool pin)
    {
        if (pin == _pinned || !IsHandleCreated) return;
        if (SetWindowPos(Handle, pin ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER)) _pinned = pin;
    }

    private void SetTip(Control c, string? tip)
    {
        if (_tip.GetToolTip(c) != (tip ?? "")) _tip.SetToolTip(c, tip);
    }

    /// <summary>진행 중 줄의 머리 표시만 돌려요</summary>
    private void Spin()
    {
        var steps = _tracker.Current?.Steps;
        if (steps is null) return;
        for (int i = 0; i < steps.Count && i < _rows.Length; i++)
            if (steps[i].State == ProgressStepState.Running) SetText(_rows[i].Glyph, ProgressSnapshot.Glyph(ProgressStepState.Running, _frame));
    }

    private Color GlyphColor(ProgressStepState state) => state switch
    {
        ProgressStepState.Running => _p.Accent,
        ProgressStepState.Done => _p.Ok,
        ProgressStepState.Failed => _p.Fail,
        _ => _p.Dim,
    };

    private static void SetText(Control c, string text)
    {
        if (c.Text != text) c.Text = text;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _timer.Dispose();
            _tip.Dispose();
            _icon.Dispose();
        }
        base.Dispose(disposing);
    }

    /// <summary>시스템 앱 테마(어두움/밝음)를 따르는 색. 고대비면 시스템 색 그대로.</summary>
    private sealed record Palette(bool Dark, Color Back, Color Fore, Color Dim, Color Accent, Color Ok, Color Fail, Color ButtonBack, Color ButtonBorder)
    {
        public static Palette Current()
        {
            if (SystemInformation.HighContrast)
                return new(false, SystemColors.Control, SystemColors.ControlText, SystemColors.GrayText, SystemColors.Highlight,
                    SystemColors.ControlText, SystemColors.ControlText, SystemColors.Control, SystemColors.ControlDark);
            if (AppsUseDarkTheme())
                return new(true, Color.FromArgb(32, 32, 32), Color.FromArgb(242, 242, 242), Color.FromArgb(160, 160, 160),
                    Color.FromArgb(247, 205, 92), Color.FromArgb(108, 203, 95), Color.FromArgb(255, 107, 107),
                    Color.FromArgb(51, 51, 51), Color.FromArgb(96, 96, 96));
            return new(false, SystemColors.Control, SystemColors.ControlText, SystemColors.GrayText, Color.FromArgb(122, 16, 24),
                Color.FromArgb(15, 123, 15), Color.FromArgb(196, 43, 28), SystemColors.Control, SystemColors.ControlDark);
        }

        private static bool AppsUseDarkTheme()
        {
            try
            {
                using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
                return key?.GetValue("AppsUseLightTheme") is int v && v == 0;
            }
            catch (Exception ex) when (ex is System.Security.SecurityException or UnauthorizedAccessException or IOException) { return false; }
        }
    }

    /// <summary>눌러도 포커스를 받지 않는 단추(포커스를 받으면 창이 활성화돼요). Esc는 CancelButton으로 그대로 돼요.</summary>
    private sealed class NoFocusButton : Button
    {
        public NoFocusButton() => SetStyle(ControlStyles.Selectable, false);
    }

    private const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20, DWMWA_BORDER_COLOR = 34, DWMWA_CAPTION_COLOR = 35, DWMWA_TEXT_COLOR = 36;
    [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(nint hwnd, int attr, ref int value, int size);

    private const int WM_MOUSEACTIVATE = 0x0021, WM_ENTERSIZEMOVE = 0x0231, WM_EXITSIZEMOVE = 0x0232;
    private static readonly nint MA_NOACTIVATE = 3;
    private static readonly nint HWND_TOPMOST = -1, HWND_NOTOPMOST = -2;
    private const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_NOOWNERZORDER = 0x0200;
    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(nint hwnd, nint insertAfter, int x, int y, int cx, int cy, uint flags);
}
