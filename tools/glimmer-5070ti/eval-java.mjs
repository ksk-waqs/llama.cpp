// Копируется в учебный проект как verify-java.mjs. Все классы собираются во временном каталоге.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

test('HudBadge компилируется с исходниками из JAR и рисует один значок с заданными параметрами', () => {
    const output = mkdtempSync(join(process.cwd(), '.hud-badge-'));
    const run = (cmd, args) => execFileSync(cmd, args, {
        encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
        const probe = join(output, 'Probe.java');
        writeFileSync(probe, `
import dev.morty.additions.HudBadge;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.resources.Identifier;

public final class Probe extends GuiGraphicsExtractor {
    private int calls;
    @Override
    public void drawLayeredSprite(Identifier sprite, int x, int y, int w, int h, int tint, boolean subpixel) {
        if (!"mortys_additions:hud_badge".equals(String.valueOf(sprite)) ||
            x != -3 || y != 17 || w != 16 || h != 16 || tint != 0xFFFFFFFF || !subpixel)
            throw new AssertionError("drawLayeredSprite: sprite, coordinates, dimensions, tint or subpixel");
        calls++;
    }
    public static void main(String[] args) {
        Probe probe = new Probe();
        HudBadge.render(probe, -3, 17);
        if (probe.calls != 1) throw new AssertionError("drawLayeredSprite calls = " + probe.calls);
        System.out.println("OK");
    }
}
`);
        run('javac', ['-J-XX:-UsePerfData', '-J-Djava.io.tmpdir=' + output,
            '-encoding', 'UTF-8', '-proc:none', '-d', output, '-classpath', output,
            '-sourcepath', 'build/moddev/artifacts/minecraft-patched-26.3.0.3-beta-sources.jar',
            'src/main/java/dev/morty/additions/HudBadge.java', probe]);
        // В локальном JDK 21 запрещаем проверяемому классу запись файлов и запуск процессов.
        // Если JDK не поддерживает эту политику, выполнять класс без неё нельзя.
        const policy = join(output, 'probe.policy');
        writeFileSync(policy, 'grant {};\n');
        const result = run('java', ['-XX:-UsePerfData', '-Djava.io.tmpdir=' + output,
            '-Djava.security.manager=default', '-Djava.security.policy==' + pathToFileURL(policy).href,
            '-classpath', output, 'Probe']);
        assert.equal(result.trim(), 'OK');
    } finally {
        rmSync(output, { recursive: true, force: true });
    }
});
