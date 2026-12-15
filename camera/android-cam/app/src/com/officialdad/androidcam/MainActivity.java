package com.officialdad.androidcam;

import android.app.Activity;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.widget.Toast;

/**
 * Launcher-экран «ADB Wi-Fi Коннектор».
 * Кнопка открывает общий экран «Для разработчиков», где доступны и
 * «Отладка по USB», и «Отладка по Wi-Fi» (без принудительного выбора Wi-Fi).
 * Сервисы CamService/AudioService эту активность никогда не запускают — её
 * открывает только пользователь из списка приложений.
 */
public class MainActivity extends Activity {

    private static final String HINT = "Включите «Для разработчиков» (7 нажатий по версии MIUI/HyperOS), затем снова нажмите «Открыть параметры разработчика»";

    private boolean leftScreen = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        View btnAdd = findViewById(R.id.btn_add);
        if (btnAdd != null) {
            btnAdd.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    openDeveloperSettings();
                }
            });
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        leftScreen = true;
    }

    /** Единая точка входа: открываем общий экран «Для разработчиков». */
    private void openDeveloperSettings() {
        leftScreen = false;
        int devSettings = 0;
        try {
            devSettings = Settings.Global.getInt(
                    getContentResolver(), Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 0);
        } catch (Throwable ignored) {
            // не удалось прочитать настройку — пробуем как обычно
        }

        // 1) Параметры разработчика выключены.
        //    На HyperOS/MIUI экран «Для разработчиков» недоступен, пока их не включат,
        //    поэтому сразу ведём в «О телефоне» с подсказкой. На чистом Android
        //    открываем экран «Для разработчиков»; если он молча не открылся — fallback.
        if (devSettings != 1) {
            String man = String.valueOf(Build.MANUFACTURER).toLowerCase();
            String brand = String.valueOf(Build.BRAND).toLowerCase();
            boolean xiaomiFamily = man.contains("xiaomi") || man.contains("redmi") || man.contains("poco")
                    || brand.contains("xiaomi") || brand.contains("redmi") || brand.contains("poco");
            if (xiaomiFamily) {
                if (startSettingsAction(Settings.ACTION_DEVICE_INFO_SETTINGS)) {
                    Toast.makeText(MainActivity.this, HINT, Toast.LENGTH_LONG).show();
                    return;
                }
            }
            if (startSettingsAction(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)) {
                new Handler(Looper.getMainLooper()).postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        if (!leftScreen && !isFinishing()) {
                            startSettingsAction(Settings.ACTION_DEVICE_INFO_SETTINGS);
                            Toast.makeText(MainActivity.this, HINT, Toast.LENGTH_LONG).show();
                        }
                    }
                }, 900);
                return;
            }
        }

        // 2) Основной путь — общий экран «Для разработчиков»: там сразу видны
        //    и «Отладка по USB», и «Отладка по Wi-Fi». Фрагмент Wi-Fi не выбираем.
        if (startSettingsAction(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)) return;

        // 3) Последний запасной вариант — «О телефоне».
        if (startSettingsAction(Settings.ACTION_DEVICE_INFO_SETTINGS)) return;

        Toast.makeText(this, "Не удалось открыть параметры разработчика", Toast.LENGTH_SHORT).show();
    }

    private boolean startSettingsAction(String action) {
        try {
            Intent i = new Intent(action);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }
}