import "server-only";
import { supabaseAdmin } from "@/lib/server/supabase-admin";
import {
  hitungRekapScoring,
  type JawabanKandidat,
} from "@/lib/server/kraepelin-scoring";
import { hitungHasilKraepelin } from "@/lib/server/kraepelin-hasil";
import type { EducationGroup } from "@/lib/server/kraepelin-norma";

const VERSI_SCORING = "kraepelin-v1";

/**
 * Grace period 3 menit setelah batas_waktu agar kandidat yang mengalami
 * gangguan koneksi/ganti jaringan saat waktu habis masih punya kesempatan
 * mengirim ulang seluruh jawaban backup sebelum auto-finalize berjalan.
 */
export const AUTO_FINALIZE_GRACE_MS = 3 * 60 * 1000;

function tentukanKelompokPendidikan(
  jenjangPendidikan: string,
  kelompokPendidikan: string
): EducationGroup | null {
  if (jenjangPendidikan === "SMA" && kelompokPendidikan === "SAINTEK") {
    return "SMA_IPA";
  }
  if (jenjangPendidikan === "SMA" && kelompokPendidikan === "SOSHUM") {
    return "SMA_IPS";
  }
  if (jenjangPendidikan === "S1" && kelompokPendidikan === "SAINTEK") {
    return "S1_IPA";
  }
  if (jenjangPendidikan === "S1" && kelompokPendidikan === "SOSHUM") {
    return "S1_IPS";
  }
  return null;
}

/**
 * Mengecek apakah sebuah sesi sudah melewati batas_waktu (+ grace period).
 */
export function isSessionExpiredForAutoFinalize(
  status: string,
  batasWaktu: string | null | undefined,
  skipGrace = false
): boolean {
  if (status !== "SEDANG_BERLANGSUNG" || !batasWaktu) return false;
  const deadlineMs = Date.parse(batasWaktu);
  if (!Number.isFinite(deadlineMs)) return false;
  const grace = skipGrace ? 0 : AUTO_FINALIZE_GRACE_MS;
  return Date.now() >= deadlineMs + grace;
}

/**
 * Menghitung skor dari jawaban tersimpan dan menyelesaikan satu sesi
 * yang sudah melewati batas_waktu melalui RPC `submit_kraepelin_assessment`.
 *
 * Aman dipanggil berulang kali (idempoten): jika sesi sudah SELESAI, langsung return false.
 */
export async function finalizeExpiredSession(
  assessmentId: string,
  options?: { skipGrace?: boolean }
): Promise<boolean> {
  const skipGrace = options?.skipGrace ?? false;

  try {
    // 1. Ambil data sesi
    const { data: assessment, error: assessmentError } = await supabaseAdmin
      .from("sesi_assessment")
      .select("id, id_kandidat, status, batas_waktu")
      .eq("id", assessmentId)
      .maybeSingle();

    if (assessmentError || !assessment) {
      return false;
    }

    if (
      !isSessionExpiredForAutoFinalize(
        assessment.status,
        assessment.batas_waktu,
        skipGrace
      )
    ) {
      return false;
    }

    // 2. Ambil data pendidikan kandidat untuk penentuan norma
    const { data: kandidat, error: kandidatError } = await supabaseAdmin
      .from("kandidat")
      .select("id, jenjang_pendidikan, kelompok_pendidikan")
      .eq("id", assessment.id_kandidat)
      .maybeSingle();

    if (kandidatError || !kandidat) {
      console.warn(
        `[AUTO-FINALIZE] Kandidat tidak ditemukan untuk sesi ${assessmentId}.`
      );
      return false;
    }

    const educationGroup = tentukanKelompokPendidikan(
      kandidat.jenjang_pendidikan,
      kandidat.kelompok_pendidikan
    );

    if (!educationGroup) {
      // Fallback: tutup status sesi agar tidak menggantung selamanya
      console.warn(
        `[AUTO-FINALIZE] Kelompok pendidikan tidak valid untuk sesi ${assessmentId}, menutup status tanpa norma.`
      );
      await supabaseAdmin
        .from("sesi_assessment")
        .update({
          status: "SELESAI",
          diselesaikan_pada: assessment.batas_waktu,
          diperbarui_pada: new Date().toISOString(),
        })
        .eq("id", assessmentId)
        .eq("status", "SEDANG_BERLANGSUNG");
      return true;
    }

    // 3. Ambil seluruh jawaban yang sudah tersimpan di database
    const { data: savedAnswers, error: answersError } = await supabaseAdmin
      .from("jawaban_assessment")
      .select("nomor_kolom, nomor_pasangan, nilai_jawaban")
      .eq("id_sesi_assessment", assessmentId);

    if (answersError) {
      console.error(
        `[AUTO-FINALIZE] Gagal mengambil jawaban sesi ${assessmentId}:`,
        answersError
      );
      return false;
    }

    const answers: JawabanKandidat = {};
    for (const item of savedAnswers ?? []) {
      const column = item.nomor_kolom;
      const pair = item.nomor_pasangan;
      const value = item.nilai_jawaban;

      if (
        Number.isInteger(column) &&
        column >= 1 &&
        column <= 50 &&
        Number.isInteger(pair) &&
        pair >= 1 &&
        pair <= 27 &&
        typeof value === "string" &&
        /^[0-9]$/.test(value)
      ) {
        answers[`${column - 1}-${pair - 1}`] = value;
      }
    }

    // 4. Hitung indikator dan norma menggunakan rumus resmi server
    const rekap = hitungRekapScoring(answers);
    const hasil = hitungHasilKraepelin(rekap, educationGroup);

    // 5. Simpan hasil & tutup sesi secara atomik lewat RPC
    const { error: rpcError } = await supabaseAdmin.rpc(
      "submit_kraepelin_assessment",
      {
        p_assessment_id: assessmentId,
        p_reason: "TIMEOUT",
        p_panker: hasil.indikator.panker.value,
        p_tianker: hasil.indikator.tianker.value,
        p_janker: hasil.indikator.janker.meanAbsoluteDeviation,
        p_hanker: hasil.indikator.hanker.value,
        p_hasil_norma: {
          educationGroup,
          panker: hasil.norma.panker,
          tianker: hasil.norma.tianker,
          janker: hasil.norma.jankerAverageDeviation,
          hanker: hasil.norma.hanker,
        },
        p_versi_scoring: VERSI_SCORING,
      }
    );

    if (rpcError) {
      // P0001 berarti sesi sudah keburu diselesaikan oleh request lain -> aman diabaikan
      if (rpcError.code === "P0001") {
        return false;
      }
      console.error(
        `[AUTO-FINALIZE] RPC gagal untuk sesi ${assessmentId}:`,
        rpcError
      );
      return false;
    }

    console.log(
      `[AUTO-FINALIZE] Sesi kadaluarsa ${assessmentId} berhasil difinalisasi otomatis (TIMEOUT).`
    );
    return true;
  } catch (error) {
    console.error(
      `[AUTO-FINALIZE] Kesalahan saat memfinalisasi sesi ${assessmentId}:`,
      error
    );
    return false;
  }
}

/**
 * Mencari seluruh sesi `SEDANG_BERLANGSUNG` yang sudah melewati batas_waktu + grace period
 * lalu memfinalisasi semuanya secara otomatis.
 */
export async function finalizeAllExpiredSessions(): Promise<number> {
  try {
    const cutoffIso = new Date(Date.now() - AUTO_FINALIZE_GRACE_MS).toISOString();

    const { data: expiredSessions, error } = await supabaseAdmin
      .from("sesi_assessment")
      .select("id")
      .eq("status", "SEDANG_BERLANGSUNG")
      .lt("batas_waktu", cutoffIso);

    if (error || !expiredSessions || expiredSessions.length === 0) {
      return 0;
    }

    const results = await Promise.allSettled(
      expiredSessions.map((s) => finalizeExpiredSession(s.id))
    );

    return results.filter(
      (r) => r.status === "fulfilled" && r.value === true
    ).length;
  } catch (error) {
    console.error("[AUTO-FINALIZE] Gagal memproses sesi kadaluarsa:", error);
    return 0;
  }
}
