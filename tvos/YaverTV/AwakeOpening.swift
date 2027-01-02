// AwakeOpening.swift — the opening of the TV and headset apps: sunrise on the PC screen.
// Same mark, colours and order as mobile/src/components/YaverSplash.tsx. Drawn, no image file.
// It lies over the app, which loads underneath, and takes no focus.

import SwiftUI

enum AwakeBrand {
    static let rust = Color(red: 184 / 255, green: 67 / 255, blue: 26 / 255)   // #b8431a
    static let cream = Color(red: 246 / 255, green: 242 / 255, blue: 234 / 255) // #f6f2ea
}

/// The mark on its 100 x 100 field (brand/make_icons.py). sun and rays go from 0 to 1.
struct AwakeMark: View {
    let size: CGFloat
    var sun: CGFloat = 1
    var rays: CGFloat = 1

    var body: some View {
        let u = size / 100
        ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: 11 * u).fill(AwakeBrand.cream)
                .frame(width: 84 * u, height: 60 * u).offset(x: 8 * u, y: 12 * u)
            RoundedRectangle(cornerRadius: 4 * u).fill(AwakeBrand.cream)
                .frame(width: 38 * u, height: 8 * u).offset(x: 31 * u, y: 80 * u)
            // Cut at the horizon, so the sun comes up from behind it.
            ZStack(alignment: .topLeading) {
                Color.clear
                Circle().fill(AwakeBrand.rust).frame(width: 34 * u, height: 34 * u)
                    .offset(x: 25 * u, y: (29 + 20 * (1 - sun)) * u)
            }
            .frame(width: 84 * u, height: 46 * u).clipped().offset(x: 8 * u, y: 12 * u)
            ForEach(0..<3, id: \.self) { i in
                Capsule().fill(AwakeBrand.rust)
                    .frame(width: 4.5 * u, height: 11.5 * u)
                    .scaleEffect(rays).opacity(Double(min(1, max(0, rays))))
                    .rotationEffect(.degrees(Double(i - 1) * 45))
                    .position(x: [32, 50, 68][i] * u, y: [35, 27.5, 35][i] * u)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Animatable, because the wave of light is invisible at both ends and only seen in between.
private struct AwakeWave: View, Animatable {
    let size: CGFloat
    var wave: CGFloat
    var animatableData: CGFloat {
        get { wave }
        set { wave = newValue }
    }

    var body: some View {
        Circle().fill(AwakeBrand.cream)
            .frame(width: size, height: size)
            .scaleEffect(0.4 + 4.6 * wave)
            .opacity(wave <= 0 ? 0 : Double(0.3 * (1 - wave)))
    }
}

private struct AwakeOpening: View {
    let mark: CGFloat
    let done: () -> Void
    @Environment(\.accessibilityReduceMotion) private var still
    @State private var sun: CGFloat = 1
    @State private var rays: CGFloat = 1
    @State private var wave: CGFloat = 0
    @State private var pop: CGFloat = 1
    @State private var name = false
    @State private var leaving = false

    var body: some View {
        ZStack {
            AwakeBrand.rust.opacity(leaving ? 0 : 1)
            AwakeWave(size: mark * 1.3, wave: wave)
            AwakeMark(size: mark, sun: sun, rays: rays)
                .scaleEffect(leaving && !still ? 7 : pop)
                .opacity(leaving ? 0 : 1)
            Text("AwakePC")
                .font(.system(size: mark * 0.26, weight: .bold))
                .foregroundStyle(AwakeBrand.cream)
                .offset(y: mark * (name ? 0.72 : 0.82))
                .opacity(name && !leaving ? 1 : 0)
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("AwakePC")
        .task { await play() }
    }

    private func play() async {
        func wait(_ ms: UInt64) async { try? await Task.sleep(nanoseconds: ms * 1_000_000) }
        if still {
            name = true
            await wait(500)
            withAnimation(.linear(duration: 0.2)) { leaving = true }
            await wait(200)
        } else {
            withAnimation(.easeIn(duration: 0.16)) { sun = 0; rays = 0; pop = 0.84 }
            await wait(160)
            withAnimation(.spring(response: 0.42, dampingFraction: 0.62)) { sun = 1 }
            withAnimation(.spring(response: 0.4, dampingFraction: 0.45)) { pop = 1 }
            await wait(190)
            withAnimation(.spring(response: 0.36, dampingFraction: 0.5)) { rays = 1 }
            withAnimation(.easeOut(duration: 0.32)) { name = true }
            withAnimation(.easeOut(duration: 0.7)) { wave = 1 }
            await wait(800)
            withAnimation(.easeIn(duration: 0.34)) { leaving = true }
            await wait(340)
        }
        done()
    }
}

private struct AwakeOpeningModifier: ViewModifier {
    let mark: CGFloat
    @State private var open = true

    func body(content: Content) -> some View {
        ZStack {
            content
            if open { AwakeOpening(mark: mark) { open = false } }
        }
    }
}

extension View {
    /// Plays the opening once over this view.
    func awakeOpening(mark: CGFloat) -> some View { modifier(AwakeOpeningModifier(mark: mark)) }
}
