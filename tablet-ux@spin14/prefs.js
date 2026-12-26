// The settings page: one switch. Four short texts do not need gettext, the two languages are here.
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class TabletUXPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const [title, subtitle] = GLib.get_language_names()[0].startsWith('uk')
            ? ['Перемотка лише після затримки', 'Швидкий свайп по пігулці тоді веде тільки до сусідньої програми']
            : ['Hold the pill to wind through apps', 'A quick swipe along it then leads to the neighbour only'];
        const row = new Adw.SwitchRow({title, subtitle});
        this.getSettings().bind('scrub-after-hold', row, 'active', Gio.SettingsBindFlags.DEFAULT);

        const group = new Adw.PreferencesGroup();
        group.add(row);
        const page = new Adw.PreferencesPage();
        page.add(group);
        window.add(page);
    }
}
